import { Writable } from 'node:stream';
import { ForbiddenError, NotFoundError, ValidationError } from '@repo/errors';
import { createLogger } from '@repo/logger';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  DB_APP_ROLE,
  anonymizeDataSubject,
  isRlsViolationError,
  isUniqueViolationError,
  parseSqlMigration,
  runTelemetryRetentionJob,
  withPlatformAdminContext,
  withTenantContext,
} from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';

interface RecordedQuery {
  text: string;
  values?: unknown[];
}

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  return createLogger({ service: 'db-unit-test', destination: sink });
}

function createMockPool(handler: (sql: string, values?: unknown[]) => Partial<QueryResult>) {
  const queries: RecordedQuery[] = [];
  let released = false;

  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      const res = handler(text, values);
      return {
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: [],
        ...res,
      };
    }),
    release: vi.fn(() => {
      released = true;
    }),
  } as unknown as PoolClient;

  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      const res = handler(text, values);
      return {
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: [],
        ...res,
      };
    }),
  } as unknown as Pool;

  return {
    pool,
    client,
    queries,
    isReleased: () => released,
  };
}

describe('@repo/db RLS transaction wrappers & migrator', () => {
  it('sets transaction-local role and school GUCs inside withTenantContext and commits', async () => {
    const mock = createMockPool(() => ({ rows: [{ ok: 1 }], rowCount: 1 }));

    const result = await withTenantContext(
      mock.pool,
      { schoolId: SCHOOL_ID, role: 'SCHOOL_ADMIN', userId: USER_ID },
      async (client) => {
        await client.query('SELECT 1');
        return 'done';
      },
    );

    expect(result).toBe('done');
    expect(mock.isReleased()).toBe(true);
    expect(mock.queries[0]?.text).toBe('BEGIN');
    expect(mock.queries[1]?.text).toBe(`SET LOCAL ROLE ${DB_APP_ROLE}`);
    expect(mock.queries[2]?.text).toContain("set_config('app.current_school_id'");
    expect(mock.queries[2]?.values).toEqual([SCHOOL_ID, 'SCHOOL_ADMIN', USER_ID]);
    expect(mock.queries[3]?.text).toBe('SELECT 1');
    expect(mock.queries[4]?.text).toBe('COMMIT');
  });

  it('rejects PLATFORM_ADMIN inside withTenantContext and rolls back on errors', async () => {
    const mock = createMockPool(() => ({ rows: [], rowCount: 0 }));

    await expect(
      withTenantContext(
        mock.pool,
        {
          schoolId: SCHOOL_ID,
          role: 'PLATFORM_ADMIN' as never,
        },
        async () => undefined,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      withTenantContext(
        mock.pool,
        { schoolId: 'not-a-uuid', role: 'PARENT' },
        async () => undefined,
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      withPlatformAdminContext(mock.pool, { userId: USER_ID }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(mock.queries.some((q) => q.text === 'ROLLBACK')).toBe(true);
    expect(mock.isReleased()).toBe(true);
  });

  it('parses Up and Down sections from SQL migrations', () => {
    const parsed = parseSqlMigration(`
-- Up Migration
CREATE TABLE example (id UUID PRIMARY KEY);

-- Down Migration
DROP TABLE example;
`);
    expect(parsed.upSql).toContain('CREATE TABLE example');
    expect(parsed.downSql).toContain('DROP TABLE example');
    expect(() => parseSqlMigration('SELECT 1;')).toThrow();
  });

  it('recognizes PostgreSQL RLS (42501) and unique (23505) error codes', () => {
    expect(isRlsViolationError({ code: '42501' })).toBe(true);
    expect(isRlsViolationError({ code: '23505' })).toBe(false);
    expect(isUniqueViolationError({ code: '23505' })).toBe(true);
  });
});

describe('@repo/db retention & anonymization workflows', () => {
  it('runs telemetry retention in dry-run and live modes with proper SQL sequencing', async () => {
    const dryMock = createMockPool((sql) => {
      if (sql.includes('AS buckets')) return { rows: [{ buckets: 2 }] };
      if (sql.includes('FROM telemetry_points')) return { rows: [{ total: 14 }] };
      if (sql.includes('FROM boarding_events')) return { rows: [{ total: 3 }] };
      if (sql.includes('FROM pg_inherits')) {
        return { rows: [{ part_name: 'telemetry_points_2025_01' }] };
      }
      return { rows: [], rowCount: 0 };
    });

    const drySummary = await runTelemetryRetentionJob({
      pool: dryMock.pool,
      retentionDays: 30,
      referenceDate: new Date('2026-01-15T00:00:00.000Z'),
      dryRun: true,
      logger: createSilentLogger(),
    });

    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.purgedTelemetryPoints).toBe(14);
    expect(drySummary.archivedMetricBuckets).toBe(2);
    expect(drySummary.scrubbedBoardingLocations).toBe(3);
    expect(drySummary.droppedPartitions).toEqual(['telemetry_points_2025_01']);
    expect(drySummary.auditLogId).toBeNull();

    const liveMock = createMockPool((sql) => {
      if (sql.includes('INSERT INTO telemetry_route_metrics_daily')) {
        return { rows: [{ id: 'bucket-1' }, { id: 'bucket-2' }], rowCount: 2 };
      }
      if (sql.includes('DELETE FROM telemetry_points')) {
        return { rows: [], rowCount: 14 };
      }
      if (sql.includes('UPDATE boarding_events')) {
        return { rows: [], rowCount: 3 };
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return { rows: [{ id: 'audit-1' }], rowCount: 1 };
      }
      if (sql.includes('ensure_telemetry_partition')) {
        return { rows: [{ part_name: 'telemetry_points_2026_01' }], rowCount: 1 };
      }
      if (sql.includes('FROM pg_inherits')) {
        return { rows: [{ part_name: 'telemetry_points_2025_01' }], rowCount: 1 };
      }
      if (sql.includes('SELECT EXISTS')) {
        return { rows: [{ has_rows: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const liveSummary = await runTelemetryRetentionJob({
      pool: liveMock.pool,
      retentionDays: 30,
      referenceDate: new Date('2026-01-15T00:00:00.000Z'),
      dryRun: false,
      logger: createSilentLogger(),
    });

    expect(liveSummary.dryRun).toBe(false);
    expect(liveSummary.archivedMetricBuckets).toBe(2);
    expect(liveSummary.purgedTelemetryPoints).toBe(14);
    expect(liveSummary.scrubbedBoardingLocations).toBe(3);
    expect(liveSummary.droppedPartitions).toEqual(['telemetry_points_2025_01']);
    expect(liveSummary.auditLogId).toBe('audit-1');
    expect(
      liveMock.queries.some((q) =>
        q.text.includes('DROP TABLE IF EXISTS telemetry_points_2025_01'),
      ),
    ).toBe(true);
  });

  it('anonymizes STUDENT and USER records and fails with NotFoundError when absent', async () => {
    const studentMock = createMockPool((sql) => {
      if (sql.includes('FROM students')) return { rows: [{ anonymized_at: null }], rowCount: 1 };
      if (sql.includes('UPDATE guardian_student_links')) return { rows: [], rowCount: 2 };
      if (sql.includes('UPDATE trip_student_assignments')) return { rows: [], rowCount: 1 };
      if (sql.includes('UPDATE boarding_events')) return { rows: [], rowCount: 4 };
      if (sql.includes('INSERT INTO audit_logs'))
        return { rows: [{ id: 'audit-stu' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });

    const res = await anonymizeDataSubject({
      pool: studentMock.pool,
      schoolId: SCHOOL_ID,
      subjectType: 'STUDENT',
      subjectId: STUDENT_ID,
      actorUserId: USER_ID,
      actorRole: 'SCHOOL_ADMIN',
      reason: 'Guardian requested deletion under school privacy policy',
      logger: createSilentLogger(),
    });

    expect(res).toEqual({
      schoolId: SCHOOL_ID,
      subjectType: 'STUDENT',
      subjectId: STUDENT_ID,
      alreadyAnonymized: false,
      revokedLinksCount: 2,
      cancelledAssignmentsCount: 1,
      scrubbedBoardingEventsCount: 4,
      auditLogId: 'audit-stu',
    });

    const missingMock = createMockPool(() => ({ rows: [], rowCount: 0 }));
    await expect(
      anonymizeDataSubject({
        pool: missingMock.pool,
        schoolId: SCHOOL_ID,
        subjectType: 'USER',
        subjectId: USER_ID,
        actorUserId: USER_ID,
        actorRole: 'SCHOOL_ADMIN',
        reason: 'Account deletion request',
        logger: createSilentLogger(),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
