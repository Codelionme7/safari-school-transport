import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import {
  type ApiServerBundle,
  PostgresGatewayRepository,
  PostgresTokenSessionStore,
  createApiServer,
} from '@repo/api';
import { hashPassword } from '@repo/auth';
import { loadConfig } from '@repo/config';
import {
  type Pool,
  closeDatabasePool,
  createDatabasePool,
  ensureTelemetryPartitions,
  runMigrations,
  withTenantContext,
} from '@repo/db';
import { createLogger } from '@repo/logger';
import { NotificationWorkerService } from '@repo/notification-worker';
import {
  MockPushNotificationAdapter,
  MockSmsFallbackAdapter,
  NotificationDispatcher,
  PostgresNotificationRepository,
  RedisAlertDedupAndRateLimiter,
  connectLiveWebSocketClient,
} from '@repo/notifications';
import {
  type ManagedRedisStreamConnection,
  createRedisStreamConnection,
} from '@repo/telemetry-pipeline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHOOL_S6_ID = '99999999-bbbb-4999-8999-999999999906';
const ADMIN_S6_ID = '66666666-bbbb-4666-8666-666666666601';
const DRIVER_S6_ID = '66666666-bbbb-4666-8666-666666666602';
const ATTENDANT_S6_ID = '66666666-bbbb-4666-8666-666666666603';
const PARENT_CONSENTED_ID = '66666666-bbbb-4666-8666-666666666604';
const PARENT_QUIET_ID = '66666666-bbbb-4666-8666-666666666605';

const STUDENT_CONSENTED_ID = '66666666-bbbb-4666-8666-666666666611';
const STUDENT_QUIET_ID = '66666666-bbbb-4666-8666-666666666612';
const BUS_S6_ID = '66666666-bbbb-4666-8666-666666666621';
const DEVICE_S6_ID = '66666666-bbbb-4666-8666-666666666622';
const ROUTE_S6_ID = '66666666-bbbb-4666-8666-666666666623';
const STOP_PICKUP_ID = '66666666-bbbb-4666-8666-666666666624';
const STOP_SCHOOL_ID = '66666666-bbbb-4666-8666-666666666625';
const TRIP_S6_ID = '66666666-bbbb-4666-8666-666666666626';

const PASSWORD = 'Step6IntegrationPass99!';

let pool: Pool | null = null;
let redisConn: ManagedRedisStreamConnection | null = null;
let server: ApiServerBundle | null = null;
let notifWorker: NotificationWorkerService | null = null;
let pushAdapter: MockPushNotificationAdapter | null = null;
let smsAdapter: MockSmsFallbackAdapter | null = null;
let baseHttpUrl = '';
let infraAvailable = false;

const runTag = Math.random().toString(16).slice(2, 10);
const notificationStreamKey = `safari:e2e:${runTag}:step6:notifications`;
const dlqStreamKey = `safari:e2e:${runTag}:step6:dlq`;

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'step6-e2e-integration', destination: sink });
}

async function cleanStep6Data(targetPool: Pool): Promise<void> {
  await targetPool.query('DELETE FROM notification_deliveries WHERE school_id = $1', [
    SCHOOL_S6_ID,
  ]);
  await targetPool.query('DELETE FROM guardian_notification_preferences WHERE school_id = $1', [
    SCHOOL_S6_ID,
  ]);
  await targetPool.query('DELETE FROM boarding_events WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM trip_student_assignments WHERE school_id = $1', [
    SCHOOL_S6_ID,
  ]);
  await targetPool.query('DELETE FROM trips WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM route_stops WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM routes WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM buses WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM guardian_student_links WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM students WHERE school_id = $1', [SCHOOL_S6_ID]);
  await targetPool.query('DELETE FROM users WHERE school_id = $1', [SCHOOL_S6_ID]);
}

describe('Step 6 Offline Boarding Sync, Scoped WebSockets & Push-to-SMS Failover Integration', () => {
  beforeAll(async () => {
    const config = loadConfig({ envFilePath: '.env.example' });
    const candidatePool = createDatabasePool(config.database, {
      applicationName: 'safari-step6-integration',
    });
    const candidateRedis = createRedisStreamConnection({
      url: config.redis.url,
      password: config.redis.password,
      tlsEnabled: config.redis.tlsEnabled,
      connectTimeoutMs: 2500,
    });

    try {
      await candidatePool.query('SELECT 1');
      await candidateRedis.ping();
    } catch (err) {
      await closeDatabasePool(candidatePool).catch(() => undefined);
      await candidateRedis.close().catch(() => undefined);
      if (process.env['REQUIRE_DB_TESTS'] === 'true') {
        throw err;
      }
      return;
    }

    infraAvailable = true;
    pool = candidatePool;
    redisConn = candidateRedis;

    await runMigrations(pool);
    await ensureTelemetryPartitions(pool, { monthsBack: 1, monthsAhead: 1 });

    await pool.query(
      `INSERT INTO schools (id, name, slug, country_code, timezone)
       VALUES ($1, 'Step 6 Horizon Academy', 'step6-horizon-academy', 'KE', 'Africa/Nairobi')
       ON CONFLICT (id) DO NOTHING`,
      [SCHOOL_S6_ID],
    );
    await cleanStep6Data(pool);

    const pwdHash = await hashPassword(PASSWORD, config.security.apiKeyPepper);

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_S6_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_S6_ID },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, phone_e164, full_name, password_hash) VALUES
             ($1, $6, 'SCHOOL_ADMIN', 'admin@horizon-s6.test', '+254722000001', 'Horizon Admin', $7),
             ($2, $6, 'DRIVER', 'driver@horizon-s6.test', '+254722000002', 'Horizon Driver', $7),
             ($3, $6, 'ATTENDANT', 'attendant@horizon-s6.test', '+254722000003', 'Horizon Attendant', $7),
             ($4, $6, 'PARENT', 'parent1@horizon-s6.test', '+254722000004', 'Parent Active', $7),
             ($5, $6, 'PARENT', 'parent2@horizon-s6.test', '+254722000005', 'Parent Quiet', $7)`,
          [
            ADMIN_S6_ID,
            DRIVER_S6_ID,
            ATTENDANT_S6_ID,
            PARENT_CONSENTED_ID,
            PARENT_QUIET_ID,
            SCHOOL_S6_ID,
            pwdHash,
          ],
        );

        await client.query(
          `INSERT INTO students (id, school_id, student_code, display_name, grade_level) VALUES
             ($1, $3, 'HOR-001', 'Zuri Active', 'Grade 3'),
             ($2, $3, 'HOR-002', 'Kofi Quiet', 'Grade 4')`,
          [STUDENT_CONSENTED_ID, STUDENT_QUIET_ID, SCHOOL_S6_ID],
        );

        await client.query(
          `INSERT INTO guardian_student_links (school_id, guardian_user_id, student_id, consent_status, consent_granted_at) VALUES
             ($1, $2, $4, 'GRANTED', now()),
             ($1, $3, $5, 'GRANTED', now())`,
          [
            SCHOOL_S6_ID,
            PARENT_CONSENTED_ID,
            PARENT_QUIET_ID,
            STUDENT_CONSENTED_ID,
            STUDENT_QUIET_ID,
          ],
        );

        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity)
           VALUES ($1, $2, 'KHH-600S', 'HOR-BUS-6', $3, 36)`,
          [BUS_S6_ID, SCHOOL_S6_ID, DEVICE_S6_ID],
        );

        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction)
           VALUES ($1, $2, 'Horizon Morning Route', 'HOR-R6', 'MORNING')`,
          [ROUTE_S6_ID, SCHOOL_S6_ID],
        );

        await client.query(
          `INSERT INTO route_stops (id, school_id, route_id, sequence_order, name, location, geofence_radius_meters, scheduled_offset_minutes, is_school_terminal) VALUES
             ($1, $3, $4, 1, 'Lavington Stage', ST_SetSRID(ST_MakePoint(36.7800, -1.2800), 4326)::geography, 75, 5, false),
             ($2, $3, $4, 2, 'Horizon Main Campus', ST_SetSRID(ST_MakePoint(36.8100, -1.2800), 4326)::geography, 90, 20, true)`,
          [STOP_PICKUP_ID, STOP_SCHOOL_ID, SCHOOL_S6_ID, ROUTE_S6_ID],
        );

        await client.query(
          `INSERT INTO trips (id, school_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, status, journey_state, scheduled_departure_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE, 'IN_PROGRESS', 'EN_ROUTE_PICKUP', now())`,
          [TRIP_S6_ID, SCHOOL_S6_ID, ROUTE_S6_ID, BUS_S6_ID, DRIVER_S6_ID, ATTENDANT_S6_ID],
        );

        await client.query(
          `INSERT INTO trip_student_assignments (school_id, trip_id, student_id, pickup_stop_id, dropoff_stop_id, status) VALUES
             ($1, $2, $3, $5, $6, 'ASSIGNED'),
             ($1, $2, $4, $5, $6, 'ASSIGNED')`,
          [
            SCHOOL_S6_ID,
            TRIP_S6_ID,
            STUDENT_CONSENTED_ID,
            STUDENT_QUIET_ID,
            STOP_PICKUP_ID,
            STOP_SCHOOL_ID,
          ],
        );
      },
    );

    const logger = createSilentLogger();
    const tokenStore = new PostgresTokenSessionStore(
      pool,
      redisConn.client,
      `safari:e2e:${runTag}:jti:`,
    );
    const gatewayRepo = new PostgresGatewayRepository(pool, config.security.apiKeyPepper);
    const notifRepo = new PostgresNotificationRepository(pool);
    const streamDriver = redisConn.driver;

    pushAdapter = new MockPushNotificationAdapter();
    smsAdapter = new MockSmsFallbackAdapter();

    const bundleBox: { current: ApiServerBundle | null } = { current: null };

    const dispatcher = new NotificationDispatcher({
      repository: notifRepo,
      pushAdapter,
      smsAdapter,
      gate: new RedisAlertDedupAndRateLimiter(redisConn.client, `safari:e2e:${runTag}:notif:`),
      config: {
        pushAckTimeoutMs: 120,
        dedupTtlSeconds: 3600,
        rateLimitMaxPerWindow: 20,
        rateLimitWindowSeconds: 300,
        smsSenderId: 'SAFARIBUS',
      },
      logger,
    });

    notifWorker = new NotificationWorkerService({
      streamDriver,
      notificationStreamKey,
      dlqStreamKey,
      consumerGroup: `s6-notif-group-${runTag}`,
      consumerName: 's6-worker-1',
      dispatcher,
      logger,
    });
    await notifWorker.init();

    server = createApiServer({
      config: {
        ...config,
        api: {
          ...config.api,
          rateLimitMaxPerMinute: 500,
          authRateLimitMaxPerMinute: 100,
        },
      },
      logger,
      repository: gatewayRepo,
      tokenStore,
      notificationRepository: notifRepo,
      notificationDispatcher: dispatcher,
      onBoardingNotificationEvent: async (ev) => {
        if (bundleBox.current) {
          await bundleBox.current.wsHub.broadcastDomainEvent(ev);
        }
        await streamDriver.xaddBatch(notificationStreamKey, [{ payload: JSON.stringify(ev) }]);
      },
    });
    bundleBox.current = server;

    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address() as AddressInfo;
    baseHttpUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (notifWorker) {
      await notifWorker.stop();
    }
    if (server) {
      await server.app.close();
    }
    if (pool) {
      await cleanStep6Data(pool).catch(() => undefined);
      await closeDatabasePool(pool);
    }
    if (redisConn) {
      await redisConn.close();
    }
  });

  async function oauthLogin(email: string): Promise<string> {
    if (!server) throw new Error('server not initialized');
    const res = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'password',
        email,
        password: PASSWORD,
        school_slug: 'step6-horizon-academy',
      },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { access_token: string }).access_token;
  }

  it('verifies live Postgres RLS offline boarding reconciliation, WebSocket RBAC, quiet hours, and Push-to-SMS failover', async (ctx) => {
    if (!infraAvailable || !server || !pool || !notifWorker || !pushAdapter || !smsAdapter) {
      ctx.skip();
      return;
    }

    const parentActiveToken = await oauthLogin('parent1@horizon-s6.test');
    const parentQuietToken = await oauthLogin('parent2@horizon-s6.test');
    const driverToken = await oauthLogin('driver@horizon-s6.test');
    const attendantToken = await oauthLogin('attendant@horizon-s6.test');
    const adminToken = await oauthLogin('admin@horizon-s6.test');

    // 1. Configure Parent 1 (FCM active, quiet hours disabled for test determinism) & Parent 2 (00:00 -> 23:59 quiet hours active!)
    const pref1Res = await server.app.inject({
      method: 'PUT',
      url: '/api/v1/parent/notification-preferences',
      headers: { authorization: `Bearer ${parentActiveToken}` },
      payload: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: false,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        criticalBypassQuietHours: false,
        fcmToken: 'fcm-live-parent1-token-001',
      },
    });
    expect(pref1Res.statusCode).toBe(200);

    const pref2Res = await server.app.inject({
      method: 'PUT',
      url: '/api/v1/parent/notification-preferences',
      headers: { authorization: `Bearer ${parentQuietToken}` },
      payload: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: true,
        quietHoursStart: '00:00',
        quietHoursEnd: '23:59',
        timezone: 'UTC',
        criticalBypassQuietHours: false,
        fcmToken: 'fcm-live-parent2-token-002',
      },
    });
    expect(pref2Res.statusCode).toBe(200);

    // 2. Connect authenticated WebSockets for Parent 1, Driver, and School Admin
    const parentWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${parentActiveToken}` },
    });
    const driverWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    const adminWs = await connectLiveWebSocketClient({
      url: `${baseHttpUrl}/ws/v1/trips/live`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(parentWs.ok && driverWs.ok && adminWs.ok).toBe(true);
    if (!parentWs.ok || !driverWs.ok || !adminWs.ok) return;

    try {
      // 3. Offline Attendant Batch Sync: out-of-order ALIGHTED (07:35) before BOARDED (07:10) for Student 1 + NO_SHOW for Student 2
      const batchRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/attendant/boarding-sync',
        headers: { authorization: `Bearer ${attendantToken}` },
        payload: {
          events: [
            {
              idempotency_key: `s6-e2e-${runTag}-alight-1`,
              trip_id: TRIP_S6_ID,
              student_id: STUDENT_CONSENTED_ID,
              event_type: 'ALIGHTED',
              device_ts: '2026-02-16T07:35:00.000Z',
              stop_id: STOP_SCHOOL_ID,
              verification_method: 'RFID',
            },
            {
              idempotency_key: `s6-e2e-${runTag}-board-1`,
              trip_id: TRIP_S6_ID,
              student_id: STUDENT_CONSENTED_ID,
              event_type: 'BOARDED',
              device_ts: '2026-02-16T07:10:00.000Z',
              stop_id: STOP_PICKUP_ID,
              verification_method: 'RFID',
            },
            {
              idempotency_key: `s6-e2e-${runTag}-noshow-2`,
              trip_id: TRIP_S6_ID,
              student_id: STUDENT_QUIET_ID,
              event_type: 'NO_SHOW',
              device_ts: '2026-02-16T07:11:00.000Z',
              stop_id: STOP_PICKUP_ID,
              verification_method: 'MANUAL_PIN',
            },
          ],
        },
      });
      expect(batchRes.statusCode).toBe(200);
      const batchJson = batchRes.json() as {
        synced_count: number;
        superseded_count: number;
      };
      expect(batchJson.synced_count).toBe(3);
      expect(batchJson.superseded_count).toBe(1);

      // Replay duplicate idempotency_key -> HTTP 200 deduplicated
      const dupRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/attendant/boarding-confirmations',
        headers: { authorization: `Bearer ${attendantToken}` },
        payload: {
          idempotency_key: `s6-e2e-${runTag}-alight-1`,
          trip_id: TRIP_S6_ID,
          student_id: STUDENT_CONSENTED_ID,
          event_type: 'ALIGHTED',
          device_ts: '2026-02-16T07:35:00.000Z',
        },
      });
      expect(dupRes.statusCode).toBe(200);
      expect((dupRes.json() as { deduplicated: boolean }).deduplicated).toBe(true);

      // Verify Parent 1 WebSocket received ONLY Student 1's winning ALIGHTED state (never Student 2!)
      const parentWsMsgs = await parentWs.client.waitForMessageCount(1);
      expect(parentWsMsgs[0]).toMatchObject({
        type: 'PARENT_TRIP_UPDATE',
        eventType: 'STUDENT_ALIGHTED',
        studentId: STUDENT_CONSENTED_ID,
        boardingStatus: 'ALIGHTED',
      });
      expect(JSON.stringify(parentWsMsgs)).not.toContain('Kofi Quiet');

      // Driver WebSocket receives ZERO student boarding PII frames!
      expect(driverWs.client.receivedMessages).toHaveLength(0);

      // Admin WebSocket received both tenant student updates
      const adminWsMsgs = await adminWs.client.waitForMessageCount(2);
      expect(adminWsMsgs).toHaveLength(2);

      // 4. Notification Worker consumes stream -> Parent 1 gets FCM Push; Parent 2 suppressed by quiet hours!
      const stepMetrics = await notifWorker.processOnce(new Date('2026-02-16T12:00:00.000Z'));
      expect(stepMetrics.processedOk).toBe(2);
      expect(pushAdapter.sentPushes).toHaveLength(1);
      expect(pushAdapter.sentPushes[0]?.guardianUserId).toBe(PARENT_CONSENTED_ID);
      expect(smsAdapter.sentMessages).toHaveLength(0);

      // 5. Wait past 120ms pushAckTimeoutMs without ACK -> sweep triggers automatic SMS fallback in Postgres!
      const sweepRes = await notifWorker.runFailoverSweep(new Date('2026-02-16T12:00:01.000Z'));
      expect(sweepRes.escalatedCount).toBe(1);
      expect(sweepRes.smsSentCount).toBe(1);
      expect(smsAdapter.sentMessages).toHaveLength(1);
      expect(smsAdapter.sentMessages[0]?.phoneE164).toBe('+254722000004');
      expect(smsAdapter.sentMessages[0]?.message).toContain('Zuri Active');

      // 6. Verify EXCEPTION confirmation + ACK via REST endpoint prevents SMS fallback!
      const excRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/attendant/boarding-confirmations',
        headers: { authorization: `Bearer ${attendantToken}` },
        payload: {
          idempotency_key: `s6-e2e-${runTag}-exc-1`,
          trip_id: TRIP_S6_ID,
          student_id: STUDENT_CONSENTED_ID,
          event_type: 'EXCEPTION',
          device_ts: '2026-02-16T07:40:00.000Z',
          exception_code: 'PICKUP_AUTHORIZATION_CHECK',
          exception_notes: 'Verified alternate pickup PIN with school admin',
        },
      });
      expect(excRes.statusCode).toBe(201);

      await notifWorker.processOnce(new Date('2026-02-16T12:01:00.000Z'));
      expect(pushAdapter.sentPushes).toHaveLength(2);
      const secondPushId = pushAdapter.sentPushes[1]?.deliveryId ?? '';

      const restAck = await server.app.inject({
        method: 'POST',
        url: `/api/v1/parent/notifications/${secondPushId}/ack`,
        headers: { authorization: `Bearer ${parentActiveToken}` },
      });
      expect(restAck.statusCode).toBe(200);

      const postAckSweep = await notifWorker.runFailoverSweep(new Date('2026-02-16T12:02:00.000Z'));
      expect(postAckSweep.smsSentCount).toBe(0);
      expect(smsAdapter.sentMessages).toHaveLength(1);

      // 7. Verify School Admin audit logs contain every Step 6 boarding & notification action
      const auditRes = await server.app.inject({
        method: 'GET',
        url: '/api/v1/admin/audit-logs',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(auditRes.statusCode).toBe(200);
      expect(auditRes.body).toContain('BOARDING_EVENT_RECORDED');
      expect(auditRes.body).toContain('BOARDING_OFFLINE_OUT_OF_ORDER_RECONCILED');
      expect(auditRes.body).toContain('BOARDING_SYNC_DUPLICATE_REPLAY');
      expect(auditRes.body).toContain('BOARDING_EXCEPTION_RECORDED');
      expect(auditRes.body).toContain('PARENT_PUSH_NOTIFICATION_ACKED');
    } finally {
      await parentWs.client.close();
      await driverWs.client.close();
      await adminWs.client.close();
    }
  });
});
