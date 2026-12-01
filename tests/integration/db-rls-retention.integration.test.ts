import { loadConfig } from '@repo/config';
import {
  anonymizeDataSubject,
  appendAuditLog,
  closeDatabasePool,
  createDatabasePool,
  ensureTelemetryPartitions,
  isRlsViolationError,
  isUniqueViolationError,
  runMigrations,
  runTelemetryRetentionJob,
  withPlatformAdminContext,
  withTenantContext,
} from '@repo/db';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHOOL_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SCHOOL_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

const ADMIN_A_ID = '11111111-aaaa-4111-8111-111111111101';
const DRIVER_A_ID = '11111111-aaaa-4111-8111-111111111102';
const ATTENDANT_A_ID = '11111111-aaaa-4111-8111-111111111103';
const PARENT_A1_ID = '11111111-aaaa-4111-8111-111111111104';
const PARENT_A2_ID = '11111111-aaaa-4111-8111-111111111105';
const STUDENT_A_ID = '11111111-aaaa-4111-8111-111111111106';
const BUS_A_ID = '11111111-aaaa-4111-8111-111111111107';
const DEVICE_A_ID = '11111111-aaaa-4111-8111-111111111108';
const ROUTE_A_ID = '11111111-aaaa-4111-8111-111111111109';
const STOP_A_ID = '11111111-aaaa-4111-8111-111111111110';
const TRIP_A_ID = '11111111-aaaa-4111-8111-111111111111';

const ADMIN_B_ID = '22222222-bbbb-4222-8222-222222222201';
const DRIVER_B_ID = '22222222-bbbb-4222-8222-222222222202';
const STUDENT_B_ID = '22222222-bbbb-4222-8222-222222222206';
const BUS_B_ID = '22222222-bbbb-4222-8222-222222222207';
const DEVICE_B_ID = '22222222-bbbb-4222-8222-222222222208';
const ROUTE_B_ID = '22222222-bbbb-4222-8222-222222222209';
const TRIP_B_ID = '22222222-bbbb-4222-8222-222222222211';

let pool: Pool | null = null;
let dbAvailable = false;

async function resetTestTenants(targetPool: Pool): Promise<void> {
  await targetPool.query('DELETE FROM telemetry_points WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query(
    'DELETE FROM telemetry_route_metrics_daily WHERE school_id = ANY($1::uuid[])',
    [[SCHOOL_A_ID, SCHOOL_B_ID]],
  );
  await targetPool.query('DELETE FROM boarding_events WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM trip_student_assignments WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM trips WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM route_stops WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM routes WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM buses WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM guardian_student_links WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM students WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  await targetPool.query('DELETE FROM users WHERE school_id = ANY($1::uuid[])', [
    [SCHOOL_A_ID, SCHOOL_B_ID],
  ]);
  // audit_logs has an append-only trigger; for test cleanup, test-scoped cleanup is avoided by using
  // unique IDs or disabling only if owner needs fresh school rows (schools delete is RESTRICT on audit_logs).
}

describe('Step 2 PostgreSQL + PostGIS RLS & Retention Integration', () => {
  beforeAll(async () => {
    const config = loadConfig({ envFilePath: '.env.example' });
    const candidatePool = createDatabasePool(config.database, {
      applicationName: 'safari-db-integration-test',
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
    const secondRun = await runMigrations(pool);
    expect(secondRun.applied).toEqual([]);

    // Ensure clean state for deterministic assertions (upsert schools)
    await pool.query(
      `INSERT INTO schools (id, name, slug, country_code, timezone)
       VALUES
         ($1, 'Alpha Synthetic Academy', 'alpha-synthetic-test', 'KE', 'Africa/Nairobi'),
         ($2, 'Beta Synthetic Academy', 'beta-synthetic-test', 'KE', 'Africa/Nairobi')
       ON CONFLICT (id) DO NOTHING`,
      [SCHOOL_A_ID, SCHOOL_B_ID],
    );
    await resetTestTenants(pool);

    // Seed School A via tenant context
    await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, phone_e164, full_name) VALUES
             ($1, $5, 'SCHOOL_ADMIN', 'admin-a@alpha.test', '+254700000001', 'Alpha Admin'),
             ($2, $5, 'DRIVER', 'driver-a@alpha.test', '+254700000002', 'Alpha Driver'),
             ($3, $5, 'ATTENDANT', 'attendant-a@alpha.test', '+254700000003', 'Alpha Attendant'),
             ($4, $5, 'PARENT', 'parent-a1@alpha.test', '+254700000004', 'Alpha Parent One')`,
          [ADMIN_A_ID, DRIVER_A_ID, ATTENDANT_A_ID, PARENT_A1_ID, SCHOOL_A_ID],
        );

        await client.query(
          `INSERT INTO users (id, school_id, role, email, phone_e164, full_name)
           VALUES ($1, $2, 'PARENT', 'parent-a2@alpha.test', '+254700000005', 'Alpha Parent Two')`,
          [PARENT_A2_ID, SCHOOL_A_ID],
        );

        await client.query(
          `INSERT INTO students (id, school_id, student_code, display_name, grade_level, rfid_tag_hash)
           VALUES ($1, $2, 'STU-A-001', 'Synthetic Student A', 'Grade 4', 'rfid_hash_a1')`,
          [STUDENT_A_ID, SCHOOL_A_ID],
        );

        await client.query(
          `INSERT INTO guardian_student_links (
             school_id, guardian_user_id, student_id, relationship, consent_status, consent_granted_at
           ) VALUES ($1, $2, $3, 'MOTHER', 'GRANTED', now())`,
          [SCHOOL_A_ID, PARENT_A1_ID, STUDENT_A_ID],
        );

        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity)
           VALUES ($1, $2, 'KAA-001A', 'BUS-A1', $3, 42)`,
          [BUS_A_ID, SCHOOL_A_ID, DEVICE_A_ID],
        );

        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction)
           VALUES ($1, $2, 'Alpha Morning Route', 'R-A1', 'MORNING')`,
          [ROUTE_A_ID, SCHOOL_A_ID],
        );

        await client.query(
          `INSERT INTO route_stops (id, school_id, route_id, sequence_order, name, location, geofence_radius_meters)
           VALUES ($1, $2, $3, 1, 'Stop A1', ST_SetSRID(ST_MakePoint(36.8219, -1.2921), 4326)::geography, 100)`,
          [STOP_A_ID, SCHOOL_A_ID, ROUTE_A_ID],
        );

        await client.query(
          `INSERT INTO trips (id, school_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, status, scheduled_departure_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE, 'IN_PROGRESS', now())`,
          [TRIP_A_ID, SCHOOL_A_ID, ROUTE_A_ID, BUS_A_ID, DRIVER_A_ID, ATTENDANT_A_ID],
        );

        await client.query(
          `INSERT INTO trip_student_assignments (school_id, trip_id, student_id, pickup_stop_id, status)
           VALUES ($1, $2, $3, $4, 'ASSIGNED')`,
          [SCHOOL_A_ID, TRIP_A_ID, STUDENT_A_ID, STOP_A_ID],
        );
      },
    );

    // Seed School B via tenant context
    await withTenantContext(
      pool,
      { schoolId: SCHOOL_B_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_B_ID },
      async (client) => {
        await client.query(
          `INSERT INTO users (id, school_id, role, email, phone_e164, full_name) VALUES
             ($1, $3, 'SCHOOL_ADMIN', 'admin-b@beta.test', '+254700000101', 'Beta Admin'),
             ($2, $3, 'DRIVER', 'driver-b@beta.test', '+254700000102', 'Beta Driver')`,
          [ADMIN_B_ID, DRIVER_B_ID, SCHOOL_B_ID],
        );

        await client.query(
          `INSERT INTO students (id, school_id, student_code, display_name, grade_level)
           VALUES ($1, $2, 'STU-B-001', 'Synthetic Student B', 'Grade 6')`,
          [STUDENT_B_ID, SCHOOL_B_ID],
        );

        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity)
           VALUES ($1, $2, 'KBB-002B', 'BUS-B1', $3, 36)`,
          [BUS_B_ID, SCHOOL_B_ID, DEVICE_B_ID],
        );

        await client.query(
          `INSERT INTO routes (id, school_id, name, code, direction)
           VALUES ($1, $2, 'Beta Morning Route', 'R-B1', 'MORNING')`,
          [ROUTE_B_ID, SCHOOL_B_ID],
        );

        await client.query(
          `INSERT INTO trips (id, school_id, route_id, bus_id, driver_user_id, service_date, status, scheduled_departure_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, 'SCHEDULED', now())`,
          [TRIP_B_ID, SCHOOL_B_ID, ROUTE_B_ID, BUS_B_ID, DRIVER_B_ID],
        );
      },
    );
  });

  afterAll(async () => {
    if (pool) {
      await closeDatabasePool(pool);
    }
  });

  it('enforces RLS isolation for cross-tenant reads, writes, updates, and pooled connections', async (ctx) => {
    if (!dbAvailable || !pool) {
      ctx.skip();
      return;
    }

    // 1. School A admin sees only School A students and buses
    const schoolAStudents = await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
      async (client) => {
        const res = await client.query<{ id: string }>('SELECT id FROM students');
        return res.rows.map((r) => r.id);
      },
    );
    expect(schoolAStudents).toEqual([STUDENT_A_ID]);

    // 2. School A cannot INSERT into School B
    await expect(
      withTenantContext(
        pool,
        { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
        async (client) => {
          await client.query(
            `INSERT INTO students (school_id, student_code, display_name)
             VALUES ($1, 'CROSS-TENANT', 'Intruder')`,
            [SCHOOL_B_ID],
          );
        },
      ),
    ).rejects.toSatisfy((err: unknown) => isRlsViolationError(err));

    // 3. School A cannot UPDATE or DELETE School B rows
    const crossUpdateCount = await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
      async (client) => {
        const res = await client.query(
          `UPDATE students SET display_name = 'Tampered' WHERE id = $1`,
          [STUDENT_B_ID],
        );
        return res.rowCount ?? 0;
      },
    );
    expect(crossUpdateCount).toBe(0);

    // 4. Parent A1 sees their guardian link; Parent A2 in the SAME school sees zero links ("Visibility Without Exposure")
    const p1Links = await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'PARENT', userId: PARENT_A1_ID },
      async (client) => {
        const res = await client.query('SELECT id FROM guardian_student_links');
        return res.rowCount ?? 0;
      },
    );
    expect(p1Links).toBe(1);

    const p2Links = await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'PARENT', userId: PARENT_A2_ID },
      async (client) => {
        const res = await client.query('SELECT id FROM guardian_student_links');
        return res.rowCount ?? 0;
      },
    );
    expect(p2Links).toBe(0);

    // 5. Connection pool leak safety: a fresh safari_app transaction without tenant GUCs sees 0 rows
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE safari_app');
      const leaked = await client.query('SELECT id FROM students');
      expect(leaked.rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('supports PostGIS geofence checks, boarding idempotency, and append-only audit_logs', async (ctx) => {
    if (!dbAvailable || !pool) {
      ctx.skip();
      return;
    }

    const idempKey = `board-${Date.now()}`;

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'ATTENDANT', userId: ATTENDANT_A_ID },
      async (client) => {
        const geoRes = await client.query<{ inside: boolean }>(
          `SELECT ST_DWithin(
             location,
             ST_SetSRID(ST_MakePoint(36.8221, -1.2922), 4326)::geography,
             geofence_radius_meters
           ) AS inside
           FROM route_stops
           WHERE id = $1`,
          [STOP_A_ID],
        );
        expect(geoRes.rows[0]?.inside).toBe(true);

        await client.query(
          `INSERT INTO boarding_events (
             school_id, trip_id, bus_id, student_id, stop_id, actor_user_id,
             idempotency_key, action, verification_method, verified, override_flag,
             location, device_ts
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, 'BOARDED', 'RFID', true, false,
             ST_SetSRID(ST_MakePoint(36.8219, -1.2921), 4326)::geography,
             now() - INTERVAL '45 days'
           )`,
          [SCHOOL_A_ID, TRIP_A_ID, BUS_A_ID, STUDENT_A_ID, STOP_A_ID, ATTENDANT_A_ID, idempKey],
        );
      },
    );

    // Duplicate idempotency_key must be rejected in its own transaction so the first insert remains committed.
    await expect(
      withTenantContext(
        pool,
        { schoolId: SCHOOL_A_ID, role: 'ATTENDANT', userId: ATTENDANT_A_ID },
        async (client) => {
          await client.query(
            `INSERT INTO boarding_events (
               school_id, trip_id, bus_id, student_id, stop_id, actor_user_id,
               idempotency_key, action, verification_method, verified, override_flag,
               device_ts
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'BOARDED', 'RFID', true, false, now())`,
            [SCHOOL_A_ID, TRIP_A_ID, BUS_A_ID, STUDENT_A_ID, STOP_A_ID, ATTENDANT_A_ID, idempKey],
          );
        },
      ),
    ).rejects.toSatisfy((err: unknown) => isUniqueViolationError(err));

    // audit_logs append-only enforcement even for PLATFORM_ADMIN (separate transactions avoid 25P02 aborted state)
    const logId = await withPlatformAdminContext(pool, { userId: ADMIN_A_ID }, async (client) =>
      appendAuditLog(client, {
        schoolId: SCHOOL_A_ID,
        actorUserId: ADMIN_A_ID,
        actorRole: 'SCHOOL_ADMIN',
        action: 'TEST_APPEND_ONLY',
        resourceType: 'trip',
        resourceId: TRIP_A_ID,
      }),
    );

    await expect(
      withPlatformAdminContext(pool, { userId: ADMIN_A_ID }, async (client) => {
        await client.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE id = $1`, [logId]);
      }),
    ).rejects.toSatisfy((err: unknown) => isRlsViolationError(err));

    await expect(
      withPlatformAdminContext(pool, { userId: ADMIN_A_ID }, async (client) => {
        await client.query('DELETE FROM audit_logs WHERE id = $1', [logId]);
      }),
    ).rejects.toSatisfy((err: unknown) => isRlsViolationError(err));
  });

  it('aggregates & purges telemetry older than 30 days and executes data-subject anonymization', async (ctx) => {
    if (!dbAvailable || !pool) {
      ctx.skip();
      return;
    }

    const now = new Date();
    const oldTs1 = new Date(now.getTime() - 45 * 86_400_000);
    const oldTs2 = new Date(oldTs1.getTime() + 60_000);
    const freshTs = new Date(now.getTime() - 2 * 86_400_000);

    await ensureTelemetryPartitions(pool, {
      monthsBack: 3,
      monthsAhead: 1,
      referenceDate: now,
    });

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'DRIVER', userId: DRIVER_A_ID },
      async (client) => {
        await client.query(
          `INSERT INTO telemetry_points (
             school_id, bus_id, trip_id, device_id, location, speed_kmh, heading_deg,
             ignition_on, battery_pct, door_state, panic_button_pressed, synthetic, device_ts
           ) VALUES
             ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint(36.8200, -1.2920), 4326)::geography, 45.0, 90, true, 92, 'closed', false, true, $5),
             ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint(36.8290, -1.2920), 4326)::geography, 95.0, 90, true, 90, 'closed', true, true, $6),
             ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint(36.8310, -1.2920), 4326)::geography, 35.0, 90, true, 88, 'closed', false, true, $7)`,
          [
            SCHOOL_A_ID,
            BUS_A_ID,
            TRIP_A_ID,
            DEVICE_A_ID,
            oldTs1.toISOString(),
            oldTs2.toISOString(),
            freshTs.toISOString(),
          ],
        );
      },
    );

    const summary = await runTelemetryRetentionJob({
      pool,
      retentionDays: 30,
      overspeedThresholdKmh: 80,
      referenceDate: now,
      dropExpiredPartitions: false,
    });

    expect(summary.purgedTelemetryPoints).toBeGreaterThanOrEqual(2);
    expect(summary.archivedMetricBuckets).toBeGreaterThanOrEqual(1);
    expect(summary.scrubbedBoardingLocations).toBeGreaterThanOrEqual(1);

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
      async (client) => {
        const remaining = await client.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM telemetry_points',
        );
        expect(remaining.rows[0]?.count).toBe(1);

        const metrics = await client.query<{
          point_count: number;
          overspeed_point_count: number;
          panic_event_count: number;
          approx_distance_km: string;
        }>(
          'SELECT point_count, overspeed_point_count, panic_event_count, approx_distance_km FROM telemetry_route_metrics_daily',
        );

        expect(metrics.rows[0]?.point_count).toBe(2);
        expect(metrics.rows[0]?.overspeed_point_count).toBe(1);
        expect(metrics.rows[0]?.panic_event_count).toBe(1);
        expect(Number(metrics.rows[0]?.approx_distance_km)).toBeGreaterThan(0.5);
      },
    );

    // Anonymize Student A and verify PII removal + consent revocation + audit entry
    const anonResult = await anonymizeDataSubject({
      pool,
      schoolId: SCHOOL_A_ID,
      subjectType: 'STUDENT',
      subjectId: STUDENT_A_ID,
      actorUserId: ADMIN_A_ID,
      actorRole: 'SCHOOL_ADMIN',
      reason: 'Guardian requested deletion after graduation',
    });

    expect(anonResult.alreadyAnonymized).toBe(false);
    expect(anonResult.revokedLinksCount).toBe(1);
    expect(anonResult.cancelledAssignmentsCount).toBe(1);

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_A_ID, role: 'SCHOOL_ADMIN', userId: ADMIN_A_ID },
      async (client) => {
        const stu = await client.query<{
          display_name: string;
          rfid_tag_hash: string | null;
          anonymized_at: Date | null;
        }>('SELECT display_name, rfid_tag_hash, anonymized_at FROM students WHERE id = $1', [
          STUDENT_A_ID,
        ]);
        expect(stu.rows[0]?.display_name).toBe('Anonymized Student');
        expect(stu.rows[0]?.rfid_tag_hash).toBeNull();
        expect(stu.rows[0]?.anonymized_at).not.toBeNull();

        const link = await client.query<{ consent_status: string }>(
          'SELECT consent_status FROM guardian_student_links WHERE student_id = $1',
          [STUDENT_A_ID],
        );
        expect(link.rows[0]?.consent_status).toBe('REVOKED');
      },
    );
  });
});
