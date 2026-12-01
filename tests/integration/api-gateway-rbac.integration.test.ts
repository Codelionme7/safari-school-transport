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
  closeDatabasePool,
  createDatabasePool,
  ensureTelemetryPartitions,
  runMigrations,
  withTenantContext,
} from '@repo/db';
import { createLogger } from '@repo/logger';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHOOL_C_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const SCHOOL_D_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';

const ADMIN_C_ID = '33333333-cccc-4333-8333-333333333301';
const DRIVER_C_ID = '33333333-cccc-4333-8333-333333333302';
const ATTENDANT_C_ID = '33333333-cccc-4333-8333-333333333303';
const PARENT_C_ID = '33333333-cccc-4333-8333-333333333304';
const PLATFORM_OP_ID = '33333333-cccc-4333-8333-333333333399';

const CHILD_C_GRANTED = '33333333-cccc-4333-8333-333333333311';
const CHILD_C_UNCONSENTED = '33333333-cccc-4333-8333-333333333312';
const CHILD_C_NEIGHBOR = '33333333-cccc-4333-8333-333333333313';
const BUS_C_ID = '33333333-cccc-4333-8333-333333333321';
const DEVICE_C_ID = '33333333-cccc-4333-8333-333333333322';
const ROUTE_C_ID = '33333333-cccc-4333-8333-333333333323';
const STOP_C1_ID = '33333333-cccc-4333-8333-333333333324';
const STOP_C2_ID = '33333333-cccc-4333-8333-333333333325';
const TRIP_C_ID = '33333333-cccc-4333-8333-333333333326';

const ADMIN_D_ID = '44444444-dddd-4444-8444-444444444401';
const DRIVER_D_ID = '44444444-dddd-4444-8444-444444444402';
const CHILD_D_ID = '44444444-dddd-4444-8444-444444444411';
const BUS_D_ID = '44444444-dddd-4444-8444-444444444421';
const DEVICE_D_ID = '44444444-dddd-4444-8444-444444444422';
const ROUTE_D_ID = '44444444-dddd-4444-8444-444444444423';
const TRIP_D_ID = '44444444-dddd-4444-8444-444444444426';

const PASSWORD = 'GatewayIntegrationPass99!';

let pool: Pool | null = null;
let server: ApiServerBundle | null = null;
let dbAvailable = false;

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'api-db-integration', destination: sink });
}

async function cleanGatewayTestData(targetPool: Pool): Promise<void> {
  const schools = [SCHOOL_C_ID, SCHOOL_D_ID];
  await targetPool.query('DELETE FROM telemetry_points WHERE school_id = ANY($1::uuid[])', [
    schools,
  ]);
  await targetPool.query('DELETE FROM boarding_events WHERE school_id = ANY($1::uuid[])', [
    schools,
  ]);
  await targetPool.query('DELETE FROM trip_student_assignments WHERE school_id = ANY($1::uuid[])', [
    schools,
  ]);
  await targetPool.query('DELETE FROM trips WHERE school_id = ANY($1::uuid[])', [schools]);
  await targetPool.query('DELETE FROM route_stops WHERE school_id = ANY($1::uuid[])', [schools]);
  await targetPool.query('DELETE FROM routes WHERE school_id = ANY($1::uuid[])', [schools]);
  await targetPool.query('DELETE FROM buses WHERE school_id = ANY($1::uuid[])', [schools]);
  await targetPool.query('DELETE FROM guardian_student_links WHERE school_id = ANY($1::uuid[])', [
    schools,
  ]);
  await targetPool.query('DELETE FROM students WHERE school_id = ANY($1::uuid[])', [schools]);
  await targetPool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [PLATFORM_OP_ID]);
  await targetPool.query('DELETE FROM users WHERE school_id = ANY($1::uuid[]) OR id = $2', [
    schools,
    PLATFORM_OP_ID,
  ]);
}

describe('Step 3 Fastify API Gateway + PostgreSQL RLS End-to-End Integration', () => {
  beforeAll(async () => {
    const config = loadConfig({ envFilePath: '.env.example' });
    const candidatePool = createDatabasePool(config.database, {
      applicationName: 'safari-api-gateway-integration-test',
    });

    try {
      await candidatePool.query('SELECT 1');
      dbAvailable = true;
      pool = candidatePool;
    } catch (error) {
      await closeDatabasePool(candidatePool);
      if (process.env['REQUIRE_DB_TESTS'] === 'true') {
        throw error;
      }
      return;
    }

    await runMigrations(pool);
    await ensureTelemetryPartitions(pool, { monthsBack: 1, monthsAhead: 1 });

    await pool.query(
      `INSERT INTO schools (id, name, slug, country_code, timezone)
       VALUES
         ($1, 'Cedar Synthetic School', 'cedar-synthetic-school', 'KE', 'Africa/Nairobi'),
         ($2, 'Delta Synthetic School', 'delta-synthetic-school', 'KE', 'Africa/Nairobi')
       ON CONFLICT (id) DO NOTHING`,
      [SCHOOL_C_ID, SCHOOL_D_ID],
    );
    await cleanGatewayTestData(pool);

    const passwordHash = await hashPassword(PASSWORD, config.security.apiKeyPepper);

    // Seed platform admin
    await pool.query(
      `INSERT INTO users (id, school_id, role, email, full_name, password_hash, is_active)
       VALUES ($1, NULL, 'PLATFORM_ADMIN', 'platform-ops@safari.test', 'Platform Ops', $2, true)`,
      [PLATFORM_OP_ID, passwordHash],
    );

    // Seed School C via RLS context
    await withTenantContext(
      pool,
      { schoolId: SCHOOL_C_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_C_ID },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, phone_e164, full_name, password_hash) VALUES
             ($1, $5, 'SCHOOL_ADMIN', 'admin@cedar.test', '+254711000001', 'Cedar Admin', $6),
             ($2, $5, 'DRIVER', 'driver@cedar.test', '+254711000002', 'Cedar Driver', $6),
             ($3, $5, 'ATTENDANT', 'attendant@cedar.test', '+254711000003', 'Cedar Attendant', $6),
             ($4, $5, 'PARENT', 'parent@cedar.test', '+254711000004', 'Cedar Parent', $6)`,
          [ADMIN_C_ID, DRIVER_C_ID, ATTENDANT_C_ID, PARENT_C_ID, SCHOOL_C_ID, passwordHash],
        );

        await client.query(
          `INSERT INTO students (id, school_id, student_code, display_name, grade_level, rfid_tag_hash) VALUES
             ($1, $4, 'CED-001', 'Consented Kid One', 'Grade 3', 'secret_rfid_c1'),
             ($2, $4, 'CED-002', 'Unconsented Sibling Two', 'Grade 5', 'secret_rfid_c2'),
             ($3, $4, 'CED-003', 'Other Family Kid Three', 'Grade 2', 'secret_rfid_c3')`,
          [CHILD_C_GRANTED, CHILD_C_UNCONSENTED, CHILD_C_NEIGHBOR, SCHOOL_C_ID],
        );

        await client.query(
          `INSERT INTO guardian_student_links (school_id, guardian_user_id, student_id, consent_status, consent_granted_at)
           VALUES
             ($1, $2, $3, 'GRANTED', now()),
             ($1, $2, $4, 'PENDING', NULL)`,
          [SCHOOL_C_ID, PARENT_C_ID, CHILD_C_GRANTED, CHILD_C_UNCONSENTED],
        );

        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity)
           VALUES ($1, $2, 'KCC-301C', 'CED-BUS-1', $3, 40)`,
          [BUS_C_ID, SCHOOL_C_ID, DEVICE_C_ID],
        );

        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction)
           VALUES ($1, $2, 'Cedar Morning Loop', 'CED-R1', 'MORNING')`,
          [ROUTE_C_ID, SCHOOL_C_ID],
        );

        await client.query(
          `INSERT INTO route_stops (id, school_id, route_id, sequence_order, name, location, geofence_radius_meters, scheduled_offset_minutes)
           VALUES
             ($1, $3, $4, 1, 'Cedar Stop Alpha', ST_SetSRID(ST_MakePoint(36.8200, -1.2900), 4326)::geography, 80, 8),
             ($2, $3, $4, 2, 'Hidden Neighbor Stop', ST_SetSRID(ST_MakePoint(36.8400, -1.2900), 4326)::geography, 80, 20)`,
          [STOP_C1_ID, STOP_C2_ID, SCHOOL_C_ID, ROUTE_C_ID],
        );

        await client.query(
          `INSERT INTO trips (id, school_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, status, scheduled_departure_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE, 'IN_PROGRESS', now())`,
          [TRIP_C_ID, SCHOOL_C_ID, ROUTE_C_ID, BUS_C_ID, DRIVER_C_ID, ATTENDANT_C_ID],
        );

        await client.query(
          `INSERT INTO trip_student_assignments (school_id, trip_id, student_id, pickup_stop_id, status)
           VALUES
             ($1, $2, $3, $6, 'ASSIGNED'),
             ($1, $2, $4, $7, 'ASSIGNED'),
             ($1, $2, $5, $7, 'ASSIGNED')`,
          [
            SCHOOL_C_ID,
            TRIP_C_ID,
            CHILD_C_GRANTED,
            CHILD_C_UNCONSENTED,
            CHILD_C_NEIGHBOR,
            STOP_C1_ID,
            STOP_C2_ID,
          ],
        );

        await client.query(
          `INSERT INTO telemetry_points (
             school_id, bus_id, trip_id, device_id, location, speed_kmh, heading_deg,
             ignition_on, battery_pct, door_state, panic_button_pressed, synthetic, device_ts
           ) VALUES (
             $1, $2, $3, $4,
             ST_SetSRID(ST_MakePoint(36.8000, -1.2900), 4326)::geography,
             36.0, 90, true, 95, 'closed', false, true, now()
           )`,
          [SCHOOL_C_ID, BUS_C_ID, TRIP_C_ID, DEVICE_C_ID],
        );
      },
    );

    // Seed School D to verify cross-school isolation through HTTP routes
    await withTenantContext(
      pool,
      { schoolId: SCHOOL_D_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_D_ID },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, full_name, password_hash) VALUES
             ($1, $3, 'SCHOOL_ADMIN', 'admin@delta.test', 'Delta Admin', $4),
             ($2, $3, 'DRIVER', 'driver@delta.test', 'Delta Driver', $4)`,
          [ADMIN_D_ID, DRIVER_D_ID, SCHOOL_D_ID, passwordHash],
        );
        await client.query(
          `INSERT INTO students (id, school_id, student_code, display_name)
           VALUES ($1, $2, 'DEL-001', 'Delta Secret Student')`,
          [CHILD_D_ID, SCHOOL_D_ID],
        );
        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity)
           VALUES ($1, $2, 'KDD-401D', 'DEL-BUS-1', $3, 32)`,
          [BUS_D_ID, SCHOOL_D_ID, DEVICE_D_ID],
        );
        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction)
           VALUES ($1, $2, 'Delta Route', 'DEL-R1', 'MORNING')`,
          [ROUTE_D_ID, SCHOOL_D_ID],
        );
        await client.query(
          `INSERT INTO trips (id, school_id, route_id, bus_id, driver_user_id, service_date, status, scheduled_departure_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, 'IN_PROGRESS', now())`,
          [TRIP_D_ID, SCHOOL_D_ID, ROUTE_D_ID, BUS_D_ID, DRIVER_D_ID],
        );
      },
    );

    const tokenStore = new PostgresTokenSessionStore(pool);
    const repository = new PostgresGatewayRepository(pool, config.security.apiKeyPepper);
    server = createApiServer({
      config: {
        ...config,
        api: {
          ...config.api,
          rateLimitMaxPerMinute: 500,
          authRateLimitMaxPerMinute: 100,
        },
      },
      logger: createSilentLogger(),
      repository,
      tokenStore,
    });
  });

  afterAll(async () => {
    if (server) {
      await server.app.close();
    }
    if (pool) {
      await closeDatabasePool(pool);
    }
  });

  async function oauthLogin(email: string, schoolSlug?: string) {
    if (!server) throw new Error('server not initialized');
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
    return res.json() as { access_token: string; refresh_token: string };
  }

  it('executes live Postgres OAuth2 login, refresh rotation, and replay-theft family revocation', async (ctx) => {
    if (!dbAvailable || !server) {
      ctx.skip();
      return;
    }

    const first = await oauthLogin('parent@cedar.test', 'cedar-synthetic-school');
    const rotatedRes = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: first.refresh_token },
    });
    expect(rotatedRes.statusCode).toBe(200);
    const second = rotatedRes.json() as { access_token: string; refresh_token: string };

    // Replay consumed first refresh token -> revokes whole family in PostgreSQL refresh_tokens
    const replay = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: first.refresh_token },
    });
    expect(replay.statusCode).toBe(401);

    const secondAttempt = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: second.refresh_token },
    });
    expect(secondAttempt.statusCode).toBe(401);
  });

  it('enforces end-to-end PostGIS relative ETA, RBAC boundaries, and zero cross-student/cross-school PII leakage', async (ctx) => {
    if (!dbAvailable || !server) {
      ctx.skip();
      return;
    }

    const parent = await oauthLogin('parent@cedar.test', 'cedar-synthetic-school');
    const driver = await oauthLogin('driver@cedar.test', 'cedar-synthetic-school');
    const attendant = await oauthLogin('attendant@cedar.test', 'cedar-synthetic-school');
    const adminC = await oauthLogin('admin@cedar.test', 'cedar-synthetic-school');
    const platform = await oauthLogin('platform-ops@safari.test');

    // 1. PARENT sees PostGIS-computed relative ETA ONLY for consented child
    const parentTrips = await server.app.inject({
      method: 'GET',
      url: '/api/v1/parent/children/trips',
      headers: { authorization: `Bearer ${parent.access_token}` },
    });
    expect(parentTrips.statusCode).toBe(200);
    expect(parentTrips.body).toContain('Consented Kid One');
    expect(parentTrips.body).toContain('Cedar Stop Alpha');
    expect(parentTrips.body).not.toContain('Unconsented Sibling Two');
    expect(parentTrips.body).not.toContain('Other Family Kid Three');
    expect(parentTrips.body).not.toContain('Hidden Neighbor Stop');
    expect(parentTrips.body).not.toContain('Delta Secret Student');
    expect(parentTrips.body).not.toContain('36.8');

    const parsedParent = parentTrips.json() as {
      childrenTrips: Array<{ relativeEtaMinutes: number }>;
    };
    expect(parsedParent.childrenTrips).toHaveLength(1);
    expect(parsedParent.childrenTrips[0]?.relativeEtaMinutes).toBeGreaterThanOrEqual(3);

    // 2. DRIVER HUD shows vehicle + stops only, no student names
    const hud = await server.app.inject({
      method: 'GET',
      url: '/api/v1/driver/hud',
      headers: { authorization: `Bearer ${driver.access_token}` },
    });
    expect(hud.statusCode).toBe(200);
    expect(hud.body).toContain('KCC-301C');
    expect(hud.body).toContain('Cedar Stop Alpha');
    expect(hud.body).not.toContain('Consented Kid One');
    expect(hud.body).not.toContain('Other Family Kid Three');

    // 3. ATTENDANT sees School C trip roster, records idempotent boarding, blocked from School D trip
    const attRoster = await server.app.inject({
      method: 'GET',
      url: `/api/v1/attendant/trips/${TRIP_C_ID}/roster`,
      headers: { authorization: `Bearer ${attendant.access_token}` },
    });
    expect(attRoster.statusCode).toBe(200);
    expect(attRoster.body).toContain('Consented Kid One');
    expect(attRoster.body).not.toContain('secret_rfid_c1');
    expect(attRoster.body).not.toContain('+254711000004');

    const crossSchoolTrip = await server.app.inject({
      method: 'GET',
      url: `/api/v1/attendant/trips/${TRIP_D_ID}/roster`,
      headers: { authorization: `Bearer ${attendant.access_token}` },
    });
    expect(crossSchoolTrip.statusCode).toBe(403);

    const boardRes = await server.app.inject({
      method: 'POST',
      url: `/api/v1/attendant/trips/${TRIP_C_ID}/boarding-events`,
      headers: { authorization: `Bearer ${attendant.access_token}` },
      payload: {
        studentId: CHILD_C_GRANTED,
        stopId: STOP_C1_ID,
        idempotencyKey: 'e2e-board-c1',
        action: 'BOARDED',
        verificationMethod: 'RFID',
        verified: true,
        overrideFlag: false,
        deviceTs: new Date().toISOString(),
        location: { lat: -1.29, lng: 36.82 },
      },
    });
    expect(boardRes.statusCode).toBe(201);

    // 4. SCHOOL_ADMIN sees only Cedar School roster & audit logs (never Delta School)
    const adminRoster = await server.app.inject({
      method: 'GET',
      url: '/api/v1/admin/roster',
      headers: { authorization: `Bearer ${adminC.access_token}` },
    });
    expect(adminRoster.statusCode).toBe(200);
    expect(adminRoster.body).toContain('Consented Kid One');
    expect(adminRoster.body).not.toContain('Delta Secret Student');
    expect(adminRoster.body).not.toContain('secret_rfid_c1');

    const adminAudit = await server.app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs',
      headers: { authorization: `Bearer ${adminC.access_token}` },
    });
    expect(adminAudit.statusCode).toBe(200);
    expect(adminAudit.body).toContain('PARENT_ACTIVE_TRIPS_VIEWED');
    expect(adminAudit.body).toContain('ATTENDANT_ROSTER_VIEWED');
    expect(adminAudit.body).toContain('BOARDING_EVENT_RECORDED');

    // 5. PLATFORM_ADMIN gets aggregated metrics ONLY and is blocked from minor PII endpoints
    const metrics = await server.app.inject({
      method: 'GET',
      url: '/api/v1/platform/metrics',
      headers: { authorization: `Bearer ${platform.access_token}` },
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).not.toContain('Consented Kid One');
    expect(metrics.body).not.toContain('Delta Secret Student');

    const platformBlocked = await server.app.inject({
      method: 'GET',
      url: '/api/v1/admin/roster',
      headers: { authorization: `Bearer ${platform.access_token}` },
    });
    expect(platformBlocked.statusCode).toBe(403);
  });
});
