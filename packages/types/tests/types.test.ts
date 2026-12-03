import { describe, expect, it } from 'vitest';
import {
  BoardingEventSchema,
  ConsentStatusSchema,
  DbUserRoleSchema,
  DriverHudViewSchema,
  E164PhoneSchema,
  EncryptedTrackerEnvelopeSchema,
  GeoJsonPolygonSchema,
  HealthCheckResponseSchema,
  JourneyDomainEventSchema,
  JourneyStateSchema,
  NormalizedTelemetryRecordSchema,
  OfflineBoardingConfirmationSchema,
  ParentChildTripViewSchema,
  ParentWebSocketFrameSchema,
  PlatformHealthMetricsResponseSchema,
  SafetyAlertSchema,
  TelemetryBatchSchema,
  TelemetryDlqRecordSchema,
  TelemetryEventSchema,
  buildTelemetryTopic,
  parseTelemetryTopic,
} from '../src/index.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_ID = '22222222-2222-4222-8222-222222222222';
const BUS_ID = '33333333-3333-4333-8333-333333333333';
const DEVICE_ID = '44444444-4444-4444-8444-444444444444';
const EVENT_ID = '55555555-5555-4555-8555-555555555555';
const TRIP_ID = '66666666-6666-4666-8666-666666666666';
const STUDENT_ID = '77777777-7777-4777-8777-777777777777';
const ACTOR_ID = '88888888-8888-4888-8888-888888888888';

describe('@repo/types primitives and GeoJSON', () => {
  it('validates E.164 phone numbers strictly', () => {
    expect(E164PhoneSchema.safeParse('+254712345678').success).toBe(true);
    expect(E164PhoneSchema.safeParse('0712345678').success).toBe(false);
    expect(E164PhoneSchema.safeParse('+012345678').success).toBe(false);
  });

  it('requires closed GeoJSON polygon rings with at least 4 coordinates', () => {
    const valid = GeoJsonPolygonSchema.safeParse({
      type: 'Polygon',
      coordinates: [
        [
          [36.81, -1.29],
          [36.82, -1.29],
          [36.82, -1.28],
          [36.81, -1.29],
        ],
      ],
    });
    expect(valid.success).toBe(true);

    const unclosed = GeoJsonPolygonSchema.safeParse({
      type: 'Polygon',
      coordinates: [
        [
          [36.81, -1.29],
          [36.82, -1.29],
          [36.82, -1.28],
          [36.81, -1.28],
        ],
      ],
    });
    expect(unclosed.success).toBe(false);
  });
});

describe('@repo/types telemetry & MQTT topic helpers', () => {
  const validEvent = {
    schemaVersion: '1.0' as const,
    eventId: EVENT_ID,
    tenantId: TENANT_ID,
    busId: BUS_ID,
    deviceId: DEVICE_ID,
    tripId: TRIP_ID,
    recordedAt: '2026-01-15T07:30:00.000Z',
    location: {
      lat: -1.2921,
      lng: 36.8219,
      accuracyMeters: 5.2,
    },
    speedKmh: 42.5,
    headingDeg: 180,
    ignitionOn: true,
    doorState: 'closed' as const,
    panicButtonPressed: false,
    synthetic: true,
  };

  it('parses a valid TelemetryEvent and TelemetryBatch', () => {
    const parsed = TelemetryEventSchema.parse(validEvent);
    expect(parsed.synthetic).toBe(true);
    expect(TelemetryBatchSchema.safeParse({ events: [validEvent] }).success).toBe(true);
  });

  it('rejects out-of-range latitude, speed, and missing timezone offset', () => {
    expect(
      TelemetryEventSchema.safeParse({
        ...validEvent,
        location: { lat: 95, lng: 36.8 },
      }).success,
    ).toBe(false);

    expect(
      TelemetryEventSchema.safeParse({
        ...validEvent,
        speedKmh: 300,
      }).success,
    ).toBe(false);

    expect(
      TelemetryEventSchema.safeParse({
        ...validEvent,
        recordedAt: '2026-01-15T07:30:00',
      }).success,
    ).toBe(false);
  });

  it('builds and parses canonical MQTT telemetry topics', () => {
    const topic = buildTelemetryTopic(TENANT_ID, BUS_ID);
    expect(topic).toBe(`safari/v1/tenants/${TENANT_ID}/buses/${BUS_ID}/telemetry`);
    expect(parseTelemetryTopic(topic)).toEqual({
      tenantId: TENANT_ID,
      busId: BUS_ID,
    });
  });

  it('rejects malformed topics, wildcards, and non-UUID topic segments', () => {
    expect(parseTelemetryTopic(`safari/v1/tenants/+/buses/${BUS_ID}/telemetry`)).toBeNull();
    expect(parseTelemetryTopic(`safari/v1/tenants/${TENANT_ID}/buses/#`)).toBeNull();
    expect(
      parseTelemetryTopic(`safari/v1/tenants/not-a-uuid/buses/${BUS_ID}/telemetry`),
    ).toBeNull();
    expect(
      parseTelemetryTopic(`safari/v1/tenants/${TENANT_ID}/buses/${BUS_ID}/telemetry/extra`),
    ).toBeNull();
    expect(() => buildTelemetryTopic('bad-tenant', BUS_ID)).toThrow();
    expect(() => buildTelemetryTopic(TENANT_ID, BUS_ID, 'safari/+')).toThrow();
  });
});

describe('@repo/types safety, boarding, and health contracts', () => {
  it('validates SafetyAlert, BoardingEvent, and HealthCheckResponse', () => {
    expect(
      SafetyAlertSchema.safeParse({
        alertId: EVENT_ID,
        tenantId: TENANT_ID,
        schoolId: SCHOOL_ID,
        busId: BUS_ID,
        tripId: TRIP_ID,
        type: 'overspeed',
        severity: 'high',
        status: 'open',
        title: 'Bus speed exceeded threshold',
        description: 'Vehicle speed reached 95 km/h in 60 km/h zone.',
        location: { lat: -1.29, lng: 36.82 },
        triggeredAt: '2026-01-15T07:31:00.000Z',
      }).success,
    ).toBe(true);

    expect(
      BoardingEventSchema.safeParse({
        eventId: EVENT_ID,
        tenantId: TENANT_ID,
        schoolId: SCHOOL_ID,
        tripId: TRIP_ID,
        busId: BUS_ID,
        studentId: STUDENT_ID,
        action: 'boarded',
        verificationMethod: 'rfid',
        recordedByActorId: ACTOR_ID,
        recordedAt: '2026-01-15T07:05:00.000Z',
        location: { lat: -1.29, lng: 36.82 },
      }).success,
    ).toBe(true);

    expect(
      HealthCheckResponseSchema.safeParse({
        status: 'ok',
        service: 'safari-school-transport',
        version: '0.1.0',
        checkedAt: '2026-01-15T07:00:00.000Z',
        uptimeSeconds: 12.4,
        dependencies: [
          {
            name: 'postgres',
            status: 'up',
            latencyMs: 4.1,
          },
        ],
      }).success,
    ).toBe(true);

    expect(DbUserRoleSchema.options).toEqual([
      'PARENT',
      'DRIVER',
      'ATTENDANT',
      'SCHOOL_ADMIN',
      'PLATFORM_ADMIN',
    ]);
    expect(ConsentStatusSchema.options).toEqual(['PENDING', 'GRANTED', 'REVOKED']);

    // Strict privacy DTO schemas reject unexpected extra PII fields
    expect(
      ParentChildTripViewSchema.safeParse({
        studentId: STUDENT_ID,
        studentDisplayName: 'Child A',
        tripId: TRIP_ID,
        tripStatus: 'IN_PROGRESS',
        assignedStop: { stopId: EVENT_ID, stopName: 'Stop 1', sequenceOrder: 1 },
        relativeEtaMinutes: 6,
        boardingStatus: 'BOARDED',
        lastUpdatedAt: '2026-01-15T07:31:00.000Z',
        siblingHomeAddress: '123 Secret St',
      }).success,
    ).toBe(false);

    expect(
      DriverHudViewSchema.safeParse({
        tripId: TRIP_ID,
        tripStatus: 'IN_PROGRESS',
        vehicle: { busId: BUS_ID, registrationNumber: 'KAA-1', fleetCode: 'B1', capacity: 40 },
        route: { routeId: EVENT_ID, routeName: 'North', direction: 'MORNING' },
        nextStop: null,
        upcomingStops: [],
        studentNames: ['Leaked Child'],
      }).success,
    ).toBe(false);

    expect(
      PlatformHealthMetricsResponseSchema.safeParse({
        generatedAt: '2026-01-15T07:31:00.000Z',
        activeSchoolsCount: 3,
        activeBusesCount: 18,
        tripsInProgressCount: 5,
        telemetryPointsLast24h: 12000,
        overspeedEventsLast7d: 2,
        panicEventsLast7d: 0,
        avgFleetSpeedKmhLast7d: 38.4,
      }).success,
    ).toBe(true);

    expect(
      NormalizedTelemetryRecordSchema.safeParse({
        schemaVersion: '1.0',
        messageId: 'msg-001',
        seq: 42,
        schoolId: SCHOOL_ID,
        busId: BUS_ID,
        deviceId: DEVICE_ID,
        transport: 'mqtt',
        lat: -1.2921,
        lng: 36.8219,
        speedKmh: 38.5,
        headingDeg: 90,
        ignitionOn: true,
        batteryMv: 13800,
        batteryPct: 92,
        doorState: 'closed',
        panicButtonPressed: false,
        synthetic: true,
        deviceTs: '2026-01-15T07:31:00.000Z',
        ingestedAt: '2026-01-15T07:31:00.120Z',
      }).success,
    ).toBe(true);

    expect(
      EncryptedTrackerEnvelopeSchema.safeParse({
        encrypted: true,
        iv: '00112233445566778899aabb',
        tag: '00112233445566778899aabbccddeeff',
        ciphertext: 'deadbeef',
      }).success,
    ).toBe(true);

    expect(
      TelemetryDlqRecordSchema.safeParse({
        originalStreamKey: 'safari:telemetry:normalized',
        originalStreamId: '1700000000000-0',
        consumerGroup: 'telemetry-processors',
        consumerName: 'worker-1',
        deliveryCount: 5,
        failureReason: 'Poison payload rejected by downstream handler',
        failedAt: '2026-01-15T07:32:00.000Z',
        rawFields: { payload: '{}' },
      }).success,
    ).toBe(true);

    expect(JourneyStateSchema.options).toContain('BOARDING_WINDOW');
    expect(JourneyStateSchema.options).toContain('EXCEPTION_DEVIATION');
    expect(JourneyStateSchema.options).toContain('EXCEPTION_GPS_LOSS');

    expect(
      JourneyDomainEventSchema.safeParse({
        eventId: EVENT_ID,
        idempotencyKey: `trip:${TRIP_ID}:stop:${EVENT_ID}:bus_approaching`,
        eventType: 'BUS_APPROACHING',
        schoolId: SCHOOL_ID,
        tripId: TRIP_ID,
        routeId: TENANT_ID,
        busId: BUS_ID,
        stopId: EVENT_ID,
        stopName: 'Westlands Stage',
        previousState: 'EN_ROUTE_PICKUP',
        currentState: 'APPROACHING_STOP',
        occurredAt: '2026-01-15T07:33:00.000Z',
        etaMinutes: 4,
      }).success,
    ).toBe(true);

    expect(
      OfflineBoardingConfirmationSchema.safeParse({
        idempotency_key: 'offline-att-001',
        trip_id: TRIP_ID,
        student_id: STUDENT_ID,
        event_type: 'EXCEPTION',
        device_ts: '2026-01-15T07:34:00.000Z',
        exception_code: 'WRONG_STOP_ATTEMPT',
        exception_notes: 'Student tried alighting one stop early',
      }).success,
    ).toBe(true);

    expect(
      ParentWebSocketFrameSchema.safeParse({
        type: 'PARENT_TRIP_UPDATE',
        eventType: 'BUS_APPROACHING',
        tripId: TRIP_ID,
        studentId: STUDENT_ID,
        studentDisplayName: 'Child A',
        tripStatus: 'IN_PROGRESS',
        boardingStatus: 'BOARDED',
        stopName: 'Westlands Stage',
        relativeEtaMinutes: 3,
        occurredAt: '2026-01-15T07:34:00.000Z',
        lat: -1.2921,
      }).success,
    ).toBe(false);
  });
});
