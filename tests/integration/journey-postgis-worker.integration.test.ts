import { Writable } from 'node:stream';
import { loadConfig } from '@repo/config';
import {
  type Pool,
  closeDatabasePool,
  createDatabasePool,
  ensureTelemetryPartitions,
  runMigrations,
  withPlatformAdminContext,
  withTenantContext,
} from '@repo/db';
import {
  JourneyWorkerService,
  PostgresJourneyRepository,
  RedisStreamDomainEventPublisher,
} from '@repo/journey-worker';
import { createLogger } from '@repo/logger';
import {
  type ManagedRedisStreamConnection,
  TelemetryStreamProducer,
  createRedisStreamConnection,
} from '@repo/telemetry-pipeline';
import { JourneyDomainEventSchema, type NormalizedTelemetryRecord } from '@repo/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHOOL_G_ID = '99999999-aaaa-4999-8999-999999999907';
const BUS_G_ID = '77777777-aaaa-4777-8777-777777777701';
const DEVICE_G_ID = '77777777-aaaa-4777-8777-777777777702';
const DRIVER_G_ID = '77777777-aaaa-4777-8777-777777777703';
const ROUTE_G_ID = '77777777-aaaa-4777-8777-777777777704';
const STOP_G_PICKUP = '77777777-aaaa-4777-8777-777777777705';
const STOP_G_SCHOOL = '77777777-aaaa-4777-8777-777777777706';
const TRIP_G_ID = '77777777-aaaa-4777-8777-777777777707';

let pool: Pool | null = null;
let redisConn: ManagedRedisStreamConnection | null = null;
let infraAvailable = false;

const runTag = Math.random().toString(16).slice(2, 10);
const telemetryStreamKey = `safari:e2e:${runTag}:step5:telemetry`;
const dlqStreamKey = `safari:e2e:${runTag}:step5:dlq`;
const notificationStreamKey = `safari:e2e:${runTag}:step5:notifications`;

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'journey-postgis-integration', destination: sink });
}

async function cleanStep5Data(targetPool: Pool): Promise<void> {
  await targetPool.query('DELETE FROM journey_domain_events WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM telemetry_points WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM trips WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM route_stops WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM routes WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM buses WHERE school_id = $1', [SCHOOL_G_ID]);
  await targetPool.query('DELETE FROM users WHERE school_id = $1', [SCHOOL_G_ID]);
}

function makeLiveFrame(params: {
  seq: number;
  lat: number;
  lng: number;
  speedKmh?: number;
  doorState?: 'open' | 'closed';
  isoTs: string;
}): NormalizedTelemetryRecord {
  return {
    schemaVersion: '1.0',
    messageId: `step5-msg-${params.seq}`,
    seq: params.seq,
    schoolId: SCHOOL_G_ID,
    busId: BUS_G_ID,
    deviceId: DEVICE_G_ID,
    tripId: TRIP_G_ID,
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

describe('Step 5 PostGIS Geospatial Engine & Deterministic Journey State Machine Integration', () => {
  const baseDate = new Date();
  baseDate.setUTCSeconds(0, 0);
  const baseMs = baseDate.getTime();
  const tsAtOffsetSec = (sec: number): string => new Date(baseMs + sec * 1000).toISOString();
  const serviceDateStr = baseDate.toISOString().slice(0, 10);

  beforeAll(async () => {
    const config = loadConfig({ envFilePath: '.env.example' });
    const candidatePool = createDatabasePool(config.database, {
      applicationName: 'safari-step5-journey-integration',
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
      infraAvailable = false;
      return;
    }

    pool = candidatePool;
    redisConn = candidateRedis;

    await runMigrations(pool);
    await ensureTelemetryPartitions(pool, { monthsBack: 1, monthsAhead: 2 });
    await cleanStep5Data(pool);

    await withPlatformAdminContext(pool, {}, async (client) => {
      await client.query(
        `INSERT INTO schools (id, name, slug, timezone, retention_days)
         VALUES ($1, 'Step 5Geo Academy', 'step5-geo-academy', 'Africa/Nairobi', 30)
         ON CONFLICT (id) DO NOTHING`,
        [SCHOOL_G_ID],
      );
    });

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_G_ID, role: 'SCHOOL_ADMIN' },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, full_name, is_active)
           VALUES ($1, $2, 'DRIVER', 'driver-step5@geo.test', 'Driver Step5', true)`,
          [DRIVER_G_ID, SCHOOL_G_ID],
        );

        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity, status)
           VALUES ($1, $2, 'KDG-501A', 'GEO-1', $3, 40, 'ACTIVE')`,
          [BUS_G_ID, SCHOOL_G_ID, DEVICE_G_ID],
        );

        // Route corridor: straight east-west PostGIS LineString from lng 36.80 to 36.83 at lat -1.2921
        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction, corridor_geog, corridor_buffer_meters)
           VALUES (
             $1, $2, 'Morning East Corridor', 'R-EAST-5', 'MORNING',
             ST_GeogFromText('SRID=4326;LINESTRING(36.80 -1.2921, 36.81 -1.2921, 36.83 -1.2921)'),
             200.00
           )`,
          [ROUTE_G_ID, SCHOOL_G_ID],
        );

        await client.query(
          `INSERT INTO route_stops (
             id, school_id, route_id, sequence_order, name,
             location, geofence_radius_meters, exit_radius_meters,
             scheduled_offset_minutes, is_school_terminal
           ) VALUES
             (
               $1, $2, $3, 1, 'Kilimani Pickup Stop',
               ST_SetSRID(ST_MakePoint(36.81, -1.2921), 4326)::geography,
               75.00, 105.00, 5, false
             ),
             (
               $4, $2, $3, 2, 'Step 5 Geo Academy Campus',
               ST_SetSRID(ST_MakePoint(36.83, -1.2921), 4326)::geography,
               90.00, 125.00, 15, true
             )`,
          [STOP_G_PICKUP, SCHOOL_G_ID, ROUTE_G_ID, STOP_G_SCHOOL],
        );

        await client.query(
          `INSERT INTO trips (
             id, school_id, route_id, bus_id, driver_user_id,
             service_date, status, journey_state, scheduled_departure_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::date, 'SCHEDULED', 'SCHEDULED', $7::timestamptz
           )`,
          [
            TRIP_G_ID,
            SCHOOL_G_ID,
            ROUTE_G_ID,
            BUS_G_ID,
            DRIVER_G_ID,
            serviceDateStr,
            baseDate.toISOString(),
          ],
        );
      },
    );

    infraAvailable = true;
  });

  afterAll(async () => {
    if (redisConn) {
      await redisConn
        .deleteKeys(telemetryStreamKey, dlqStreamKey, notificationStreamKey)
        .catch(() => undefined);
      await redisConn.close();
      redisConn = null;
    }
    if (pool) {
      await cleanStep5Data(pool).catch(() => undefined);
      await closeDatabasePool(pool);
      pool = null;
    }
  });

  it('drives full PostGIS journey lifecycle (hysteresis stops, corridor deviation, GPS loss, delay, completion & idempotency)', async (ctx) => {
    if (!infraAvailable || !pool || !redisConn) {
      ctx.skip();
      return;
    }

    const repository = new PostgresJourneyRepository(pool);
    const eventPublisher = new RedisStreamDomainEventPublisher({
      driver: redisConn.driver,
      streamKey: notificationStreamKey,
    });

    const worker = new JourneyWorkerService({
      streamDriver: redisConn.driver,
      telemetryStreamKey,
      telemetryDlqStreamKey: dlqStreamKey,
      consumerGroup: 'step5-e2e-workers',
      consumerName: 'step5-worker-1',
      repository,
      eventPublisher,
      thresholds: {
        corridorBufferMeters: 200,
        deviationConsecutivePoints: 3,
        approachingRadiusMeters: 500,
        stopMinDwellSeconds: 10,
        delayThresholdMinutes: 10,
        gpsLossTimeoutSeconds: 60,
        exitConfirmPoints: 2,
      },
      batchSize: 50,
      logger: createSilentLogger(),
    });

    await worker.init();

    const producer = new TelemetryStreamProducer({
      driver: redisConn.driver,
      streamKey: telemetryStreamKey,
    });

    // Phase 1: Depart, approach Stop 1, dwell >= 10s with door open, survive hysteresis jitter at 92m, then depart > 105m
    await producer.publishBatch([
      makeLiveFrame({ seq: 1, lat: -1.2921, lng: 36.801, isoTs: tsAtOffsetSec(5) }),
      makeLiveFrame({ seq: 2, lat: -1.2921, lng: 36.8068, isoTs: tsAtOffsetSec(40) }),
      makeLiveFrame({ seq: 3, lat: -1.2921, lng: 36.8098, speedKmh: 5, isoTs: tsAtOffsetSec(60) }),
      makeLiveFrame({
        seq: 4,
        lat: -1.2921,
        lng: 36.8099,
        speedKmh: 0,
        doorState: 'open',
        isoTs: tsAtOffsetSec(72),
      }),
      // Hysteresis jitter at ~91m (inside [75m, 105m]) -> must NOT exit
      makeLiveFrame({
        seq: 5,
        lat: -1.2921,
        lng: 36.81082,
        speedKmh: 0,
        doorState: 'open',
        isoTs: tsAtOffsetSec(78),
      }),
      // 2 points > 105m -> exit Stop 1 into EN_ROUTE_SCHOOL
      makeLiveFrame({ seq: 6, lat: -1.2921, lng: 36.8114, speedKmh: 28, isoTs: tsAtOffsetSec(90) }),
      makeLiveFrame({ seq: 7, lat: -1.2921, lng: 36.8125, speedKmh: 34, isoTs: tsAtOffsetSec(96) }),
    ]);

    const poll1 = await worker.processOnce();
    expect(poll1.processedOk).toBe(7);

    // Phase 2: 3 consecutive PostGIS off-corridor points (~380m north) -> EXCEPTION_DEVIATION, then 2 points back -> ROUTE_RESUMED
    await producer.publishBatch([
      makeLiveFrame({ seq: 8, lat: -1.2886, lng: 36.814, isoTs: tsAtOffsetSec(110) }),
      makeLiveFrame({ seq: 9, lat: -1.2886, lng: 36.815, isoTs: tsAtOffsetSec(120) }),
      makeLiveFrame({ seq: 10, lat: -1.2886, lng: 36.816, isoTs: tsAtOffsetSec(130) }),
      makeLiveFrame({ seq: 11, lat: -1.2921, lng: 36.817, isoTs: tsAtOffsetSec(140) }),
      makeLiveFrame({ seq: 12, lat: -1.2921, lng: 36.818, isoTs: tsAtOffsetSec(150) }),
    ]);

    const poll2 = await worker.processOnce();
    expect(poll2.processedOk).toBe(5);

    // Phase 3: Watchdog detects > 60s GPS silence -> EXCEPTION_GPS_LOSS + GPS_SIGNAL_LOST
    const watchdogRes = await worker.runWatchdogSweep(new Date(baseMs + 240 * 1000));
    expect(watchdogRes.gpsLossTriggeredCount).toBe(1);
    expect(watchdogRes.publishedEventCount).toBe(1);

    // Phase 4: Late point at +28 min triggers GPS_SIGNAL_RESTORED + TRIP_DELAYED, then arrival at School Campus -> COMPLETED!
    await producer.publishBatch([
      makeLiveFrame({
        seq: 13,
        lat: -1.2921,
        lng: 36.822,
        speedKmh: 28,
        isoTs: tsAtOffsetSec(28 * 60),
      }),
      makeLiveFrame({
        seq: 14,
        lat: -1.2921,
        lng: 36.8298,
        speedKmh: 6,
        isoTs: tsAtOffsetSec(31 * 60),
      }),
      makeLiveFrame({
        seq: 15,
        lat: -1.2921,
        lng: 36.8299,
        speedKmh: 0,
        doorState: 'open',
        isoTs: tsAtOffsetSec(31 * 60 + 12),
      }),
    ]);

    const poll3 = await worker.processOnce();
    expect(poll3.processedOk).toBe(3);

    // Verify persisted trip state and RLS-isolated domain events in PostgreSQL
    await withTenantContext(
      pool,
      { schoolId: SCHOOL_G_ID, role: 'SCHOOL_ADMIN' },
      async (client) => {
        const tripCheck = await client.query<{ status: string; journey_state: string }>(
          'SELECT status, journey_state FROM trips WHERE id = $1',
          [TRIP_G_ID],
        );
        expect(tripCheck.rows[0]).toEqual({
          status: 'COMPLETED',
          journey_state: 'COMPLETED',
        });

        const dbEvents = await client.query<{ event_type: string; idempotency_key: string }>(
          `SELECT event_type, idempotency_key
           FROM journey_domain_events
           WHERE trip_id = $1
           ORDER BY created_at ASC`,
          [TRIP_G_ID],
        );

        const types = dbEvents.rows.map((r) => r.event_type);
        expect(types).toContain('JOURNEY_STARTED');
        expect(types).toContain('BUS_APPROACHING');
        expect(types).toContain('BOARDING_WINDOW_OPENED');
        expect(types).toContain('EN_ROUTE_SCHOOL');
        expect(types).toContain('ROUTE_DEVIATED');
        expect(types).toContain('ROUTE_RESUMED');
        expect(types).toContain('GPS_SIGNAL_LOST');
        expect(types).toContain('GPS_SIGNAL_RESTORED');
        expect(types).toContain('TRIP_DELAYED');
        expect(types).toContain('JOURNEY_COMPLETED');
      },
    );

    // Verify all emitted domain events on live Redis 7.4 notification stream are schema-valid & unique
    const streamRaw = await redisConn.driver.xrange(notificationStreamKey, '-', '+', 50);
    const streamEvents = streamRaw.map((entry) =>
      JourneyDomainEventSchema.parse(JSON.parse(entry.fields['payload'] ?? '{}')),
    );
    const uniqueIdempKeys = new Set(streamEvents.map((e) => e.idempotencyKey));
    expect(uniqueIdempKeys.size).toBe(streamEvents.length);
    expect(streamEvents.some((e) => e.eventType === 'BUS_APPROACHING')).toBe(true);
    expect(streamEvents.some((e) => e.eventType === 'ROUTE_DEVIATED')).toBe(true);
    expect(streamEvents.some((e) => e.eventType === 'TRIP_DELAYED')).toBe(true);
    expect(streamEvents.some((e) => e.eventType === 'GPS_SIGNAL_LOST')).toBe(true);
    expect(streamEvents.some((e) => e.eventType === 'JOURNEY_COMPLETED')).toBe(true);
  });
});
