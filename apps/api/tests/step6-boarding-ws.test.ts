import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { InMemoryTokenSessionStore, hashPassword } from '@repo/auth';
import { createLogger } from '@repo/logger';
import {
  InMemoryAlertDedupAndRateLimiter,
  InMemoryNotificationRepository,
  MockPushNotificationAdapter,
  MockSmsFallbackAdapter,
  NotificationDispatcher,
  connectLiveWebSocketClient,
} from '@repo/notifications';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ApiServerBundle, createApiServer } from '../src/index.js';
import { InMemoryGatewayRepository } from './helpers/in-memory-repository.js';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222201';
const DRIVER_ID = '22222222-2222-4222-8222-222222222202';
const ATTENDANT_ID = '22222222-2222-4222-8222-222222222203';
const SCHOOL_ADMIN_ID = '22222222-2222-4222-8222-222222222204';
const PLATFORM_ADMIN_ID = '22222222-2222-4222-8222-222222222205';

const CHILD_CONSENTED = '33333333-3333-4333-8333-333333333301';
const CHILD_UNCONSENTED = '33333333-3333-4333-8333-333333333302';
const TRIP_A = '44444444-4444-4444-8444-444444444401';
const ROUTE_A = '55555555-5555-4555-8555-555555555501';
const BUS_A = '66666666-6666-4666-8666-666666666601';
const STOP_1 = '77777777-7777-4777-8777-777777777701';
const STOP_2 = '77777777-7777-4777-8777-777777777702';

const PEPPER = 'step6-api-test-pepper-16chars!';
const PASSWORD = 'SafeSchoolPassword123!';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'step6-api-test', destination: sink });
}

describe('@repo/api Step 6 — Offline Attendant Boarding Sync & Authenticated Scoped WebSockets', () => {
  let server: ApiServerBundle;
  let repo: InMemoryGatewayRepository;
  let notifRepo: InMemoryNotificationRepository;
  let pushAdapter: MockPushNotificationAdapter;
  let smsAdapter: MockSmsFallbackAdapter;
  let dispatcher: NotificationDispatcher;
  let baseHttpUrl = '';

  beforeEach(async () => {
    repo = new InMemoryGatewayRepository(PEPPER);
    notifRepo = new InMemoryNotificationRepository();
    pushAdapter = new MockPushNotificationAdapter();
    smsAdapter = new MockSmsFallbackAdapter();

    const pwdHash = await hashPassword(PASSWORD, PEPPER);

    repo.seedUser({
      id: PARENT_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'parent@alpha.test',
      passwordHash: pwdHash,
      role: 'PARENT',
      isActive: true,
    });
    repo.seedUser({
      id: DRIVER_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'driver@alpha.test',
      passwordHash: pwdHash,
      role: 'DRIVER',
      isActive: true,
      assignedRouteIds: [ROUTE_A],
      assignedBusIds: [BUS_A],
    });
    repo.seedUser({
      id: ATTENDANT_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'attendant@alpha.test',
      passwordHash: pwdHash,
      role: 'ATTENDANT',
      isActive: true,
      assignedRouteIds: [ROUTE_A],
      assignedBusIds: [BUS_A],
    });
    repo.seedUser({
      id: SCHOOL_ADMIN_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'admin@alpha.test',
      passwordHash: pwdHash,
      role: 'SCHOOL_ADMIN',
      isActive: true,
    });
    repo.seedUser({
      id: PLATFORM_ADMIN_ID,
      schoolId: null,
      email: 'ops@safari-platform.test',
      passwordHash: pwdHash,
      role: 'PLATFORM_ADMIN',
      isActive: true,
    });

    repo.setGuardianConsent(SCHOOL_A, PARENT_ID, CHILD_CONSENTED, 'GRANTED');
    repo.setGuardianConsent(SCHOOL_A, PARENT_ID, CHILD_UNCONSENTED, 'PENDING');

    repo.seedParentTrips(PARENT_ID, [
      {
        studentId: CHILD_CONSENTED,
        studentDisplayName: 'Amina Consented',
        consentStatus: 'GRANTED',
        tripId: TRIP_A,
        tripStatus: 'IN_PROGRESS',
        stopId: STOP_1,
        stopName: 'Westlands Stage',
        stopSequenceOrder: 1,
        stopScheduledOffsetMinutes: 5,
        distanceToStopMeters: 1500,
        latestSpeedKmh: 30,
        boardingStatus: 'ASSIGNED',
        lastTelemetryAt: '2026-02-16T07:05:00.000Z',
      },
      {
        studentId: CHILD_UNCONSENTED,
        studentDisplayName: 'Unconsented Sibling',
        consentStatus: 'PENDING',
        tripId: TRIP_A,
        tripStatus: 'IN_PROGRESS',
        stopId: STOP_2,
        stopName: 'Sibling Stage',
        stopSequenceOrder: 2,
        stopScheduledOffsetMinutes: 12,
        distanceToStopMeters: 3000,
        latestSpeedKmh: 30,
        boardingStatus: 'ASSIGNED',
        lastTelemetryAt: '2026-02-16T07:05:00.000Z',
      },
    ]);

    repo.seedAttendantRoster({
      tripId: TRIP_A,
      schoolId: SCHOOL_A,
      attendantUserId: ATTENDANT_ID,
      source: {
        tripId: TRIP_A,
        routeId: ROUTE_A,
        routeName: 'Morning North',
        tripStatus: 'IN_PROGRESS',
        stops: [
          {
            stopId: STOP_1,
            stopName: 'Westlands Stage',
            sequenceOrder: 1,
            scheduledOffsetMinutes: 5,
          },
          {
            stopId: STOP_2,
            stopName: 'Academy Gate',
            sequenceOrder: 2,
            scheduledOffsetMinutes: 20,
          },
        ],
        students: [
          {
            studentId: CHILD_CONSENTED,
            studentCode: 'STU-001',
            displayName: 'Amina Consented',
            gradeLevel: 'Grade 4',
            pickupStopId: STOP_1,
            dropoffStopId: STOP_2,
            assignmentStatus: 'ASSIGNED',
          },
          {
            studentId: CHILD_UNCONSENTED,
            studentCode: 'STU-002',
            displayName: 'Unconsented Sibling',
            gradeLevel: 'Grade 2',
            pickupStopId: STOP_2,
            dropoffStopId: STOP_2,
            assignmentStatus: 'ASSIGNED',
          },
        ],
      },
    });

    notifRepo.seedGuardianTarget(TRIP_A, {
      schoolId: SCHOOL_A,
      guardianUserId: PARENT_ID,
      phoneE164: '+254712345678',
      studentId: CHILD_CONSENTED,
      studentDisplayName: 'Amina Consented',
      consentStatus: 'GRANTED',
      assignedStopName: 'Westlands Stage',
      preferences: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: false,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        criticalBypassQuietHours: false,
        fcmToken: 'fcm-parent-token-alpha-1',
        apnsToken: null,
      },
    });
    notifRepo.assignAttendantToTrip(SCHOOL_A, ATTENDANT_ID, TRIP_A);

    const logger = createSilentLogger();
    const hubHolder: { current: ApiServerBundle | null } = { current: null };

    dispatcher = new NotificationDispatcher({
      repository: notifRepo,
      pushAdapter,
      smsAdapter,
      gate: new InMemoryAlertDedupAndRateLimiter(),
      config: {
        pushAckTimeoutMs: 5_000,
        dedupTtlSeconds: 3600,
        rateLimitMaxPerWindow: 20,
        rateLimitWindowSeconds: 300,
        smsSenderId: 'SAFARIBUS',
      },
      logger,
    });

    server = createApiServer({
      config: {
        app: {
          env: 'test',
          serviceName: 'safari-api',
          serviceVersion: '0.1.0',
          host: '127.0.0.1',
          port: 0,
          logLevel: 'silent',
          logPretty: false,
        },
        security: {
          jwtSecret: 'test-jwt-secret-key-with-at-least-32-chars!!',
          encryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          webhookSigningSecret: 'test-webhook-secret-with-at-least-32-chars!!',
          apiKeyPepper: PEPPER,
        },
        api: {
          corsAllowedOrigins: ['http://localhost:3000'],
          jwtAccessTtlSeconds: 900,
          jwtRefreshTtlDays: 14,
          rateLimitMaxPerMinute: 200,
          authRateLimitMaxPerMinute: 50,
        },
      },
      logger,
      repository: repo,
      tokenStore: new InMemoryTokenSessionStore(),
      notificationRepository: notifRepo,
      notificationDispatcher: dispatcher,
      onBoardingNotificationEvent: async (ev) => {
        if (hubHolder.current) {
          await hubHolder.current.wsHub.broadcastDomainEvent(ev);
        }
        await dispatcher.dispatchEvent(ev, new Date('2026-02-16T05:00:00.000Z'));
      },
    });
    hubHolder.current = server;

    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address() as AddressInfo;
    baseHttpUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await server.app.close();
  });

  async function loginAs(email: string, schoolSlug?: string): Promise<string> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'password',
        email,
        password: PASSWORD,
        ...(schoolSlug ? { school_slug: schoolSlug } : {}),
      },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { access_token: string }).access_token;
  }

  it('handles out-of-order offline attendant boarding syncs, idempotency replays, EXCEPTION events, and audit logs', async () => {
    const attendantToken = await loginAs('attendant@alpha.test', 'alpha-academy');

    // Sync out-of-order batch: ALIGHTED (07:35) arrives BEFORE delayed offline BOARDED (07:10), plus NO_SHOW for student 2
    const syncRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/attendant/boarding-sync',
      headers: { authorization: `Bearer ${attendantToken}` },
      payload: {
        events: [
          {
            idempotency_key: 'offline-q-alight-1',
            trip_id: TRIP_A,
            student_id: CHILD_CONSENTED,
            event_type: 'ALIGHTED',
            device_ts: '2026-02-16T07:35:00.000Z',
            stop_id: STOP_2,
            verification_method: 'RFID',
          },
          {
            idempotency_key: 'offline-q-board-1',
            trip_id: TRIP_A,
            student_id: CHILD_CONSENTED,
            event_type: 'BOARDED',
            device_ts: '2026-02-16T07:10:00.000Z',
            stop_id: STOP_1,
            verification_method: 'RFID',
          },
          {
            idempotency_key: 'offline-q-noshow-2',
            trip_id: TRIP_A,
            student_id: CHILD_UNCONSENTED,
            event_type: 'NO_SHOW',
            device_ts: '2026-02-16T07:12:00.000Z',
            stop_id: STOP_2,
            verification_method: 'MANUAL_PIN',
          },
        ],
      },
    });

    expect(syncRes.statusCode).toBe(200);
    const body = syncRes.json() as {
      synced_count: number;
      deduplicated_count: number;
      superseded_count: number;
      results: Array<{
        idempotency_key: string;
        effective_student_status: string;
        applied_to_current_state: boolean;
        superseded_by_newer_event: boolean;
      }>;
    };

    expect(body.synced_count).toBe(3);
    expect(body.deduplicated_count).toBe(0);
    expect(body.superseded_count).toBe(1);

    // Delayed BOARDED@07:10 did NOT overwrite ALIGHTED@07:35!
    expect(body.results[1]?.idempotency_key).toBe('offline-q-board-1');
    expect(body.results[1]?.applied_to_current_state).toBe(false);
    expect(body.results[1]?.superseded_by_newer_event).toBe(true);
    expect(body.results[1]?.effective_student_status).toBe('ALIGHTED');

    // Replaying the exact same offline batch is 100% idempotent
    const replayRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/attendant/boarding-sync',
      headers: { authorization: `Bearer ${attendantToken}` },
      payload: {
        events: [
          {
            idempotency_key: 'offline-q-alight-1',
            trip_id: TRIP_A,
            student_id: CHILD_CONSENTED,
            event_type: 'ALIGHTED',
            device_ts: '2026-02-16T07:35:00.000Z',
          },
        ],
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect((replayRes.json() as { deduplicated_count: number }).deduplicated_count).toBe(1);

    // Single confirmation endpoint with EXCEPTION event_type
    const excRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/attendant/boarding-confirmations',
      headers: { authorization: `Bearer ${attendantToken}` },
      payload: {
        idempotency_key: 'offline-single-exc-1',
        trip_id: TRIP_A,
        student_id: CHILD_CONSENTED,
        event_type: 'EXCEPTION',
        device_ts: '2026-02-16T07:36:00.000Z',
        exception_code: 'GUARDIAN_NOT_AT_STOP',
        exception_notes: 'Authorized guardian delayed 2 mins at gate',
      },
    });
    expect(excRes.statusCode).toBe(201);
    expect((excRes.json() as { effective_student_status: string }).effective_student_status).toBe(
      'EXCEPTION',
    );

    // Verify audit_logs recorded every action (normal, out-of-order reconciled, duplicate replay, and exception)
    const auditActions = repo.auditLogs.map((a) => a.action);
    expect(auditActions).toContain('BOARDING_EVENT_RECORDED');
    expect(auditActions).toContain('BOARDING_OFFLINE_OUT_OF_ORDER_RECONCILED');
    expect(auditActions).toContain('BOARDING_SYNC_DUPLICATE_REPLAY');
    expect(auditActions).toContain('BOARDING_EXCEPTION_RECORDED');
  });

  it('broadcasts RBAC-scoped live updates over authenticated WebSockets and enforces live consent & ACK cancellation', async () => {
    const parentToken = await loginAs('parent@alpha.test', 'alpha-academy');
    const driverToken = await loginAs('driver@alpha.test', 'alpha-academy');
    const attendantToken = await loginAs('attendant@alpha.test', 'alpha-academy');
    const platformToken = await loginAs('ops@safari-platform.test');

    // 1. Unauthenticated & PLATFORM_ADMIN WebSocket upgrades are rejected before 101 Switching Protocols
    const unauthWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
    });
    expect(unauthWs.ok).toBe(false);
    if (!unauthWs.ok) {
      expect(unauthWs.statusCode).toBe(401);
    }

    const platformWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${platformToken}` },
    });
    expect(platformWs.ok).toBe(false);
    if (!platformWs.ok) {
      expect(platformWs.statusCode).toBe(403);
    }

    // 2. Connect PARENT and DRIVER WebSockets
    const parentWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${parentToken}` },
    });
    const driverWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    expect(parentWs.ok).toBe(true);
    expect(driverWs.ok).toBe(true);
    if (!parentWs.ok || !driverWs.ok) return;

    try {
      // Broadcast a Journey BUS_APPROACHING event containing sensitive coordinates
      await server.wsHub.broadcastDomainEvent({
        eventId: '88888888-8888-4888-8888-888888888801',
        idempotencyKey: 'ws-test-approaching-1',
        eventType: 'BUS_APPROACHING',
        schoolId: SCHOOL_A,
        tripId: TRIP_A,
        routeId: ROUTE_A,
        busId: BUS_A,
        stopId: STOP_1,
        stopName: 'Westlands Stage',
        currentState: 'APPROACHING_STOP',
        etaMinutes: 3,
        location: { lat: -1.2921, lng: 36.8219 },
        corridorDistanceMeters: 14.2,
        occurredAt: '2026-02-16T07:08:00.000Z',
        metadata: {},
      });

      const parentMsgs = await parentWs.client.waitForMessageCount(1);
      const driverMsgs = await driverWs.client.waitForMessageCount(1);

      // PARENT frame contains consented child ETA & stop name ONLY — zero coordinates, zero unconsented sibling!
      const parentRaw = JSON.stringify(parentMsgs[0]);
      expect(parentRaw).toContain('Amina Consented');
      expect(parentRaw).not.toContain('Unconsented Sibling');
      expect(parentRaw).not.toContain('-1.2921');
      expect(parentRaw).not.toContain('36.8219');
      expect(parentRaw).not.toContain('corridorDistanceMeters');

      // DRIVER frame contains stop & vehicle HUD ONLY — zero student names!
      const driverRaw = JSON.stringify(driverMsgs[0]);
      expect(driverRaw).toContain('DRIVER_TRIP_UPDATE');
      expect(driverRaw).toContain('Westlands Stage');
      expect(driverRaw).not.toContain('Amina Consented');

      // 3. Attendant confirms BOARDED -> triggers live WebSocket update to PARENT + Push notification
      const confirmRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/attendant/boarding-confirmations',
        headers: { authorization: `Bearer ${attendantToken}` },
        payload: {
          idempotency_key: 'ws-live-board-1',
          trip_id: TRIP_A,
          student_id: CHILD_CONSENTED,
          event_type: 'BOARDED',
          device_ts: '2026-02-16T07:09:00.000Z',
          stop_id: STOP_1,
        },
      });
      expect(confirmRes.statusCode).toBe(201);

      const parentMsgsAfterBoard = await parentWs.client.waitForMessageCount(2);
      expect(parentMsgsAfterBoard[1]).toMatchObject({
        type: 'PARENT_TRIP_UPDATE',
        eventType: 'STUDENT_BOARDED',
        studentId: CHILD_CONSENTED,
        boardingStatus: 'BOARDED',
      });

      // Parent acknowledges push over WebSocket -> cancels SMS fallback!
      expect(pushAdapter.sentPushes).toHaveLength(1);
      const pushDeliveryId = pushAdapter.sentPushes[0]?.deliveryId ?? '';
      parentWs.client.sendJson({ type: 'PUSH_ACK', deliveryId: pushDeliveryId });
      const parentMsgsAfterAck = await parentWs.client.waitForMessageCount(3);
      expect(parentMsgsAfterAck[2]).toMatchObject({
        type: 'PUSH_ACK_CONFIRMED',
        deliveryId: pushDeliveryId,
        acknowledged: true,
      });

      const sweep = await dispatcher.sweepUnacknowledgedPushes(
        new Date('2026-02-16T08:00:00.000Z'),
      );
      expect(sweep.smsSentCount).toBe(0);

      // 4. Revoke guardian consent mid-connection -> subsequent broadcasts send 0 frames to Parent WS!
      notifRepo.setGuardianConsent(SCHOOL_A, PARENT_ID, CHILD_CONSENTED, 'REVOKED');
      const sentCountAfterRevoke = await server.wsHub.broadcastDomainEvent({
        eventId: '88888888-8888-4888-8888-888888888802',
        idempotencyKey: 'ws-test-after-revoke',
        eventType: 'JOURNEY_COMPLETED',
        schoolId: SCHOOL_A,
        tripId: TRIP_A,
        currentState: 'COMPLETED',
        occurredAt: '2026-02-16T07:30:00.000Z',
        metadata: {},
      });
      expect(sentCountAfterRevoke).toBe(0);
    } finally {
      await parentWs.client.close();
      await driverWs.client.close();
    }
  });
});
