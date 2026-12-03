import { InvalidStateTransitionError } from '@repo/errors';
import type { Coordinates, NormalizedTelemetryRecord } from '@repo/types';
import { describe, expect, it } from 'vitest';
import {
  type JourneyRouteConfig,
  JourneyStateMachine,
  assertValidJourneyTransition,
  haversineDistanceMeters,
  pointToPolylineDistanceMeters,
  validateJourneyTransition,
} from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '22222222-2222-4222-8222-222222222222';
const ROUTE_ID = '33333333-3333-4333-8333-333333333333';
const BUS_ID = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '55555555-5555-4555-8555-555555555555';
const STOP_PICKUP = '66666666-6666-4666-8666-666666666601';
const STOP_SCHOOL = '66666666-6666-4666-8666-666666666602';

// ~1 deg lng near equator (-1.2921) is ~111,290 m; 0.001 deg lng is ~111.3 m
const DEPOT_COORD: Coordinates = { lat: -1.2921, lng: 36.8 };
const PICKUP_COORD: Coordinates = { lat: -1.2921, lng: 36.81 }; // ~1,113 m east
const SCHOOL_COORD: Coordinates = { lat: -1.2921, lng: 36.83 }; // ~3,339 m east

const ROUTE_CONFIG: JourneyRouteConfig = {
  schoolId: SCHOOL_ID,
  tripId: TRIP_ID,
  routeId: ROUTE_ID,
  busId: BUS_ID,
  scheduledDepartureAt: '2026-02-10T07:00:00.000Z',
  corridorPolyline: [DEPOT_COORD, PICKUP_COORD, SCHOOL_COORD],
  corridorBufferMeters: 200,
  stops: [
    {
      stopId: STOP_PICKUP,
      stopName: 'Westlands Pickup Stage',
      sequenceOrder: 1,
      location: PICKUP_COORD,
      enterRadiusMeters: 75,
      exitRadiusMeters: 105,
      scheduledOffsetMinutes: 5,
      isSchoolTerminal: false,
    },
    {
      stopId: STOP_SCHOOL,
      stopName: 'Safari Academy Main Campus',
      sequenceOrder: 2,
      location: SCHOOL_COORD,
      enterRadiusMeters: 90,
      exitRadiusMeters: 125,
      scheduledOffsetMinutes: 15,
      isSchoolTerminal: true,
    },
  ],
};

function makePoint(params: {
  seq: number;
  lat: number;
  lng: number;
  speedKmh?: number;
  doorState?: 'open' | 'closed' | 'unknown';
  isoTs: string;
}): NormalizedTelemetryRecord {
  return {
    schemaVersion: '1.0',
    messageId: `msg-${params.seq}`,
    seq: params.seq,
    schoolId: SCHOOL_ID,
    busId: BUS_ID,
    deviceId: DEVICE_ID,
    tripId: TRIP_ID,
    transport: 'mqtt',
    lat: params.lat,
    lng: params.lng,
    speedKmh: params.speedKmh ?? 35,
    headingDeg: 90,
    ignitionOn: true,
    batteryMv: 13800,
    doorState: params.doorState ?? 'closed',
    panicButtonPressed: false,
    synthetic: true,
    deviceTs: params.isoTs,
    ingestedAt: params.isoTs,
  };
}

describe('@repo/journey-engine state transition invariants', () => {
  it('allows valid transitions and rejects invalid transitions with InvalidStateTransitionError', () => {
    expect(validateJourneyTransition('SCHEDULED', 'EN_ROUTE_PICKUP').ok).toBe(true);
    expect(validateJourneyTransition('AT_STOP', 'BOARDING_WINDOW').ok).toBe(true);

    // Forbidden jumps & terminal state escapes
    expect(() => assertValidJourneyTransition('SCHEDULED', 'COMPLETED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidJourneyTransition('SCHEDULED', 'BOARDING_WINDOW')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidJourneyTransition('COMPLETED', 'EN_ROUTE_PICKUP')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidJourneyTransition('CANCELLED', 'AT_STOP')).toThrow(
      InvalidStateTransitionError,
    );

    const machine = new JourneyStateMachine();
    const initial = machine.createInitialSnapshot(ROUTE_CONFIG);
    const badExplicit = machine.transitionExplicitly(initial, 'BOARDING_WINDOW');
    expect(badExplicit.ok).toBe(false);
    if (!badExplicit.ok) {
      expect(badExplicit.error).toBeInstanceOf(InvalidStateTransitionError);
      expect(badExplicit.error.fromState).toBe('SCHEDULED');
      expect(badExplicit.error.toState).toBe('BOARDING_WINDOW');
    }
  });
});

describe('@repo/journey-engine geospatial math, geofence hysteresis, deviation, delay & GPS loss', () => {
  it('computes accurate Turf-compatible Haversine and polyline cross-track distances', () => {
    const dist = haversineDistanceMeters(DEPOT_COORD, PICKUP_COORD);
    expect(dist).toBeGreaterThan(1105);
    expect(dist).toBeLessThan(1120);

    // Point ~334m north of the east-west corridor (-1.2921 + 0.003 deg lat = -1.2891)
    const offTrack = pointToPolylineDistanceMeters(
      { lat: -1.2891, lng: 36.805 },
      ROUTE_CONFIG.corridorPolyline,
    );
    expect(offTrack.distanceMeters).toBeGreaterThan(325);
    expect(offTrack.distanceMeters).toBeLessThan(340);
  });

  it('enforces stop geofence hysteresis (enter/exit bands + min dwell) without GPS jitter flapping', () => {
    const machine = new JourneyStateMachine({
      approachingRadiusMeters: 500,
      stopMinDwellSeconds: 10,
      exitConfirmPoints: 2,
    });
    let snap = machine.createInitialSnapshot(ROUTE_CONFIG);

    // 1. Depart depot -> EN_ROUTE_PICKUP
    let res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 1,
        lat: -1.2921,
        lng: 36.801,
        speedKmh: 36,
        isoTs: '2026-02-10T07:00:05.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('EN_ROUTE_PICKUP');
    expect(res.events.map((e) => e.eventType)).toEqual(['JOURNEY_STARTED']);

    // 2. Within 400m of pickup stop -> APPROACHING_STOP + BUS_APPROACHING
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 2,
        lat: -1.2921,
        lng: 36.8068,
        speedKmh: 30,
        isoTs: '2026-02-10T07:01:00.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('APPROACHING_STOP');
    expect(res.events.map((e) => e.eventType)).toEqual(['BUS_APPROACHING']);
    expect(res.events[0]?.etaMinutes).toBeGreaterThanOrEqual(1);

    // 3. Noisy GPS spike jumps inside 40m at t=07:01:20, then bounces outside 130m at t=07:01:24 (< 10s dwell!) -> MUST NOT trigger AT_STOP!
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 3,
        lat: -1.2921,
        lng: 36.8097,
        speedKmh: 15,
        isoTs: '2026-02-10T07:01:20.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('APPROACHING_STOP');
    expect(res.events).toHaveLength(0);

    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 4,
        lat: -1.2921,
        lng: 36.8087,
        speedKmh: 15,
        isoTs: '2026-02-10T07:01:24.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('APPROACHING_STOP');
    expect(res.events).toHaveLength(0);

    // 4. Real arrival: enters <= 75m at 07:01:30, dwells 12s until 07:01:42 with door open -> AT_STOP -> BOARDING_WINDOW
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 5,
        lat: -1.2921,
        lng: 36.8098,
        speedKmh: 5,
        isoTs: '2026-02-10T07:01:30.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('APPROACHING_STOP');

    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 6,
        lat: -1.2921,
        lng: 36.8099,
        speedKmh: 0,
        doorState: 'open',
        isoTs: '2026-02-10T07:01:42.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('BOARDING_WINDOW');
    expect(res.events.map((e) => e.eventType)).toEqual([
      'BUS_ARRIVED_STOP',
      'BOARDING_WINDOW_OPENED',
    ]);

    // 5. GPS jitters to ~92m (outside 75m enterRadius, but INSIDE 105m exitRadius!) -> MUST NOT flap exit!
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 7,
        lat: -1.2921,
        lng: 36.81082,
        speedKmh: 0,
        doorState: 'open',
        isoTs: '2026-02-10T07:01:50.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('BOARDING_WINDOW');
    expect(res.events).toHaveLength(0);

    // 6. Bus departs > 105m for 2 consecutive points -> transitions to EN_ROUTE_SCHOOL!
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 8,
        lat: -1.2921,
        lng: 36.8113,
        speedKmh: 28,
        isoTs: '2026-02-10T07:02:00.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('BOARDING_WINDOW'); // 1st point outside exitRadius

    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 9,
        lat: -1.2921,
        lng: 36.812,
        speedKmh: 34,
        isoTs: '2026-02-10T07:02:06.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('EN_ROUTE_SCHOOL');
    expect(res.events.map((e) => e.eventType)).toEqual(['BUS_DEPARTED_STOP', 'EN_ROUTE_SCHOOL']);

    // 7. Arrive at terminal school campus and dwell 11s -> COMPLETED
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 10,
        lat: -1.2921,
        lng: 36.8298,
        speedKmh: 8,
        isoTs: '2026-02-10T07:10:00.000Z',
      }),
    );
    snap = res.snapshot;
    res = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 11,
        lat: -1.2921,
        lng: 36.8299,
        speedKmh: 0,
        isoTs: '2026-02-10T07:10:11.000Z',
      }),
    );
    snap = res.snapshot;
    expect(snap.state).toBe('COMPLETED');
    expect(res.events.map((e) => e.eventType)).toEqual(['BUS_ARRIVED_STOP', 'JOURNEY_COMPLETED']);
  });

  it('requires consecutive off-corridor points for ROUTE_DEVIATED and detects TRIP_DELAYED & GPS_SIGNAL_LOST', () => {
    const machine = new JourneyStateMachine({
      corridorBufferMeters: 200,
      deviationConsecutivePoints: 3,
      delayThresholdMinutes: 10,
      gpsLossTimeoutSeconds: 60,
    });
    let snap = machine.createInitialSnapshot(ROUTE_CONFIG);

    // Start journey
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 1, lat: -1.2921, lng: 36.801, isoTs: '2026-02-10T07:00:10.000Z' }),
    ).snapshot;

    // 2 off-corridor points (~334m north) followed by 1 on-corridor point -> NO false alarm!
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 2, lat: -1.2891, lng: 36.802, isoTs: '2026-02-10T07:00:20.000Z' }),
    ).snapshot;
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 3, lat: -1.2891, lng: 36.8025, isoTs: '2026-02-10T07:00:30.000Z' }),
    ).snapshot;
    expect(snap.state).toBe('EN_ROUTE_PICKUP');

    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 4, lat: -1.2921, lng: 36.803, isoTs: '2026-02-10T07:00:40.000Z' }),
    ).snapshot;
    expect(snap.corridor.consecutiveOutsideCount).toBe(0);

    // 3 consecutive off-corridor points -> triggers EXCEPTION_DEVIATION + ROUTE_DEVIATED!
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 5, lat: -1.2885, lng: 36.8035, isoTs: '2026-02-10T07:00:50.000Z' }),
    ).snapshot;
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 6, lat: -1.2885, lng: 36.804, isoTs: '2026-02-10T07:01:00.000Z' }),
    ).snapshot;
    const devRes = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 7, lat: -1.2885, lng: 36.8045, isoTs: '2026-02-10T07:01:10.000Z' }),
    );
    snap = devRes.snapshot;
    expect(snap.state).toBe('EXCEPTION_DEVIATION');
    expect(devRes.events[0]?.eventType).toBe('ROUTE_DEVIATED');
    expect(devRes.events[0]?.idempotencyKey).toBe(`trip:${TRIP_ID}:route_deviated:ep:1`);

    // 2 points back on corridor -> ROUTE_RESUMED
    snap = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 8, lat: -1.2921, lng: 36.8048, isoTs: '2026-02-10T07:01:20.000Z' }),
    ).snapshot;
    const resumeRes = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({ seq: 9, lat: -1.2921, lng: 36.805, isoTs: '2026-02-10T07:01:30.000Z' }),
    );
    snap = resumeRes.snapshot;
    expect(snap.state).toBe('EN_ROUTE_PICKUP');
    expect(resumeRes.events[0]?.eventType).toBe('ROUTE_RESUMED');

    // GPS signal silence > 60s -> EXCEPTION_GPS_LOSS + GPS_SIGNAL_LOST
    const lossRes = machine.evaluateGpsWatchdog(snap, '2026-02-10T07:02:45.000Z');
    snap = lossRes.snapshot;
    expect(snap.state).toBe('EXCEPTION_GPS_LOSS');
    expect(lossRes.events[0]?.eventType).toBe('GPS_SIGNAL_LOST');
    expect(lossRes.events[0]?.idempotencyKey).toBe(`trip:${TRIP_ID}:gps_signal_lost:ep:1`);

    // Next point arrives 15 minutes late (07:18:00 vs scheduled stop 1 at 07:05:00) -> GPS_SIGNAL_RESTORED + TRIP_DELAYED!
    const lateRes = machine.evaluateTelemetry(
      snap,
      ROUTE_CONFIG,
      makePoint({
        seq: 10,
        lat: -1.2921,
        lng: 36.8052,
        speedKmh: 25,
        isoTs: '2026-02-10T07:18:00.000Z',
      }),
    );
    snap = lateRes.snapshot;
    expect(snap.state).toBe('EXCEPTION_DELAY');
    expect(lateRes.events.map((e) => e.eventType)).toEqual(['GPS_SIGNAL_RESTORED', 'TRIP_DELAYED']);
    expect(lateRes.events[1]?.idempotencyKey).toBe(`trip:${TRIP_ID}:trip_delayed:ep:1`);
  });
});
