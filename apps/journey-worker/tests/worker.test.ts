import { Writable } from 'node:stream';
import type { JourneyRouteConfig } from '@repo/journey-engine';
import { createLogger } from '@repo/logger';
import { InMemoryRedisStreamDriver, TelemetryStreamProducer } from '@repo/telemetry-pipeline';
import { JourneyDomainEventSchema, type NormalizedTelemetryRecord } from '@repo/types';
import { describe, expect, it } from 'vitest';
import {
  InMemoryJourneyRepository,
  JourneyWorkerService,
  RedisStreamDomainEventPublisher,
} from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '22222222-2222-4222-8222-222222222222';
const ROUTE_ID = '33333333-3333-4333-8333-333333333333';
const BUS_ID = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '55555555-5555-4555-8555-555555555555';
const STOP_1 = '66666666-6666-4666-8666-666666666601';
const STOP_SCHOOL = '66666666-6666-4666-8666-666666666602';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'journey-worker-test', destination: sink });
}

function makeTelemetry(
  seq: number,
  lat: number,
  lng: number,
  isoTs: string,
  speedKmh = 32,
): NormalizedTelemetryRecord {
  return {
    schemaVersion: '1.0',
    messageId: `jw-msg-${seq}`,
    seq,
    schoolId: SCHOOL_ID,
    busId: BUS_ID,
    deviceId: DEVICE_ID,
    tripId: TRIP_ID,
    transport: 'mqtt',
    lat,
    lng,
    speedKmh,
    headingDeg: 90,
    ignitionOn: true,
    batteryMv: 13800,
    doorState: speedKmh === 0 ? 'open' : 'closed',
    panicButtonPressed: false,
    synthetic: true,
    deviceTs: isoTs,
    ingestedAt: isoTs,
  };
}

describe('@repo/journey-worker Redis Streams consumer, watchdog & idempotent event publishing', () => {
  it('consumes normalized telemetry, emits domain events to notification stream, deduplicates retries, and runs GPS watchdog', async () => {
    const driver = new InMemoryRedisStreamDriver();
    const telemetryStreamKey = 'safari:telemetry:normalized';
    const dlqStreamKey = 'safari:telemetry:dlq';
    const notificationStreamKey = 'safari:notifications:domain-events';

    const route: JourneyRouteConfig = {
      schoolId: SCHOOL_ID,
      tripId: TRIP_ID,
      routeId: ROUTE_ID,
      busId: BUS_ID,
      scheduledDepartureAt: '2026-02-12T07:00:00.000Z',
      corridorPolyline: [
        { lat: -1.2921, lng: 36.8 },
        { lat: -1.2921, lng: 36.81 },
        { lat: -1.2921, lng: 36.83 },
      ],
      corridorBufferMeters: 200,
      stops: [
        {
          stopId: STOP_1,
          stopName: 'Stage One',
          sequenceOrder: 1,
          location: { lat: -1.2921, lng: 36.81 },
          enterRadiusMeters: 75,
          exitRadiusMeters: 105,
          scheduledOffsetMinutes: 5,
          isSchoolTerminal: false,
        },
        {
          stopId: STOP_SCHOOL,
          stopName: 'Academy Gate',
          sequenceOrder: 2,
          location: { lat: -1.2921, lng: 36.83 },
          enterRadiusMeters: 90,
          exitRadiusMeters: 125,
          scheduledOffsetMinutes: 15,
          isSchoolTerminal: true,
        },
      ],
    };

    const repository = new InMemoryJourneyRepository();
    const eventPublisher = new RedisStreamDomainEventPublisher({
      driver,
      streamKey: notificationStreamKey,
    });

    const worker = new JourneyWorkerService({
      streamDriver: driver,
      telemetryStreamKey,
      telemetryDlqStreamKey: dlqStreamKey,
      consumerGroup: 'journey-engine-workers',
      consumerName: 'worker-1',
      repository,
      eventPublisher,
      thresholds: {
        corridorBufferMeters: 200,
        deviationConsecutivePoints: 2,
        approachingRadiusMeters: 500,
        stopMinDwellSeconds: 10,
        gpsLossTimeoutSeconds: 60,
      },
      logger: createSilentLogger(),
    });

    repository.seedTrip(route, worker.stateMachine.createInitialSnapshot(route));
    await worker.init();

    const producer = new TelemetryStreamProducer({
      driver,
      streamKey: telemetryStreamKey,
    });

    await producer.publishBatch([
      // Depart -> JOURNEY_STARTED
      makeTelemetry(1, -1.2921, 36.801, '2026-02-12T07:00:05.000Z', 35),
      // Approaching Stop 1 -> BUS_APPROACHING
      makeTelemetry(2, -1.2921, 36.807, '2026-02-12T07:01:00.000Z', 30),
      // 2 consecutive off-corridor points -> ROUTE_DEVIATED
      makeTelemetry(3, -1.2885, 36.8075, '2026-02-12T07:01:10.000Z', 32),
      makeTelemetry(4, -1.2885, 36.808, '2026-02-12T07:01:20.000Z', 32),
    ]);

    const stepRes = await worker.processOnce();
    expect(stepRes.processedOk).toBe(4);
    expect(repository.getSnapshot(TRIP_ID)?.state).toBe('EXCEPTION_DEVIATION');

    // Trigger GPS watchdog after 90s silence -> EXCEPTION_GPS_LOSS + GPS_SIGNAL_LOST
    const sweep1 = await worker.runWatchdogSweep(new Date('2026-02-12T07:03:00.000Z'));
    expect(sweep1).toEqual({
      inspectedCount: 1,
      gpsLossTriggeredCount: 1,
      publishedEventCount: 1,
    });
    expect(repository.getSnapshot(TRIP_ID)?.state).toBe('EXCEPTION_GPS_LOSS');

    // Second watchdog sweep while already in EXCEPTION_GPS_LOSS emits zero duplicate events
    const sweep2 = await worker.runWatchdogSweep(new Date('2026-02-12T07:04:00.000Z'));
    expect(sweep2.publishedEventCount).toBe(0);

    const streamEntries = await driver.xrange(notificationStreamKey, '-', '+');
    const emittedEvents = streamEntries.map((e) =>
      JourneyDomainEventSchema.parse(JSON.parse(e.fields['payload'] ?? '{}')),
    );
    expect(emittedEvents.map((e) => e.eventType)).toEqual([
      'JOURNEY_STARTED',
      'BUS_APPROACHING',
      'ROUTE_DEVIATED',
      'GPS_SIGNAL_LOST',
    ]);

    // Re-publishing the exact same domain events is 100% suppressed by idempotency keys
    const dupAttempt = await eventPublisher.publishEvents(emittedEvents);
    expect(dupAttempt.publishedIds).toHaveLength(0);
    expect(dupAttempt.deduplicatedCount).toBe(4);
    expect(await driver.xlen(notificationStreamKey)).toBe(4);
  });
});
