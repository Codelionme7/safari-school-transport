import { NotFoundError, ValidationError } from '@repo/errors';
import type { AppLogger } from '@repo/logger';
import { UuidSchema } from '@repo/types';
import type { Pool } from 'pg';
import type { Queryable } from './pool.js';
import { appendAuditLog, withPlatformAdminContext, withTenantContext } from './rls.js';

const PARTITION_NAME_REGEX = /^telemetry_points_(\d{4})_(\d{2})$/;

export interface EnsurePartitionsOptions {
  readonly monthsBack?: number;
  readonly monthsAhead?: number;
  readonly referenceDate?: Date;
}

/**
 * Ensures monthly `telemetry_points_YYYY_MM` partitions exist across the configured window.
 */
export async function ensureTelemetryPartitions(
  client: Queryable,
  options: EnsurePartitionsOptions = {},
): Promise<string[]> {
  const monthsBack = options.monthsBack ?? 1;
  const monthsAhead = options.monthsAhead ?? 6;
  const ref = options.referenceDate ?? new Date();
  const createdOrVerified: string[] = [];

  for (let offset = -monthsBack; offset <= monthsAhead; offset++) {
    const targetMonth = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + offset, 1));
    const isoDate = targetMonth.toISOString().slice(0, 10);
    const result = await client.query<{ part_name: string }>(
      'SELECT ensure_telemetry_partition($1::date) AS part_name',
      [isoDate],
    );
    const partName = result.rows[0]?.part_name;
    if (partName) {
      createdOrVerified.push(partName);
    }
  }

  return createdOrVerified;
}

export interface TelemetryRetentionOptions {
  readonly pool: Pool;
  readonly retentionDays?: number;
  readonly overspeedThresholdKmh?: number;
  readonly referenceDate?: Date;
  readonly dryRun?: boolean;
  readonly dropExpiredPartitions?: boolean;
  readonly actorUserId?: string;
  readonly logger?: AppLogger;
}

export interface TelemetryRetentionSummary {
  readonly dryRun: boolean;
  readonly retentionDays: number;
  readonly cutoffIso: string;
  readonly archivedMetricBuckets: number;
  readonly purgedTelemetryPoints: number;
  readonly scrubbedBoardingLocations: number;
  readonly droppedPartitions: string[];
  readonly ensuredPartitions: string[];
  readonly auditLogId: string | null;
}

function validateRetentionParams(options: TelemetryRetentionOptions): {
  retentionDays: number;
  overspeedKmh: number;
  cutoffDate: Date;
} {
  const retentionDays = options.retentionDays ?? 30;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new ValidationError('retentionDays must be an integer between 1 and 3650');
  }

  const overspeedKmh = options.overspeedThresholdKmh ?? 80;
  if (!Number.isFinite(overspeedKmh) || overspeedKmh <= 0 || overspeedKmh > 240) {
    throw new ValidationError('overspeedThresholdKmh must be between 1 and 240');
  }

  const ref = options.referenceDate ?? new Date();
  const cutoffDate = new Date(ref.getTime() - retentionDays * 86_400_000);
  return { retentionDays, overspeedKmh, cutoffDate };
}

function getPartitionEndUtc(partitionName: string): Date | null {
  const match = PARTITION_NAME_REGEX.exec(partitionName);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  // Month in JS Date constructor is 0-indexed, so passing `month` yields the 1st of the NEXT month.
  return new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
}

async function listExpiredPartitions(pool: Pool, cutoffDate: Date): Promise<string[]> {
  const cutoffMonthStart = new Date(
    Date.UTC(cutoffDate.getUTCFullYear(), cutoffDate.getUTCMonth(), 1, 0, 0, 0, 0),
  );

  const res = await pool.query<{ part_name: string }>(
    `SELECT c.relname AS part_name
     FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'telemetry_points'
     ORDER BY c.relname`,
  );

  const candidates: string[] = [];
  for (const row of res.rows) {
    const partEnd = getPartitionEndUtc(row.part_name);
    if (partEnd !== null && partEnd.getTime() <= cutoffMonthStart.getTime()) {
      candidates.push(row.part_name);
    }
  }
  return candidates;
}

async function dropEmptyExpiredPartitions(pool: Pool, cutoffDate: Date): Promise<string[]> {
  const candidates = await listExpiredPartitions(pool, cutoffDate);
  const dropped: string[] = [];

  for (const partName of candidates) {
    if (!PARTITION_NAME_REGEX.test(partName)) {
      continue;
    }
    const nonEmptyCheck = await pool.query<{ has_rows: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${partName} LIMIT 1) AS has_rows`,
    );
    if (!nonEmptyCheck.rows[0]?.has_rows) {
      await pool.query(`DROP TABLE IF EXISTS ${partName}`);
      dropped.push(partName);
    }
  }

  return dropped;
}

/**
 * Aggregates precise GPS telemetry older than `retentionDays` (default 30) into
 * anonymized daily route metrics (`telemetry_route_metrics_daily`), purges expired raw coordinates,
 * scrubs historical boarding coordinates, and drops empty expired monthly partitions.
 */
export async function runTelemetryRetentionJob(
  options: TelemetryRetentionOptions,
): Promise<TelemetryRetentionSummary> {
  const { retentionDays, overspeedKmh, cutoffDate } = validateRetentionParams(options);
  const cutoffIso = cutoffDate.toISOString();
  const dryRun = options.dryRun ?? false;

  if (dryRun) {
    const counts = await withPlatformAdminContext(
      options.pool,
      { userId: options.actorUserId },
      async (client) => {
        const tpRes = await client.query<{ total: number }>(
          'SELECT COUNT(*)::int AS total FROM telemetry_points WHERE device_ts < $1',
          [cutoffIso],
        );
        const bucketRes = await client.query<{ buckets: number }>(
          `SELECT COUNT(*)::int AS buckets
           FROM (
             SELECT DISTINCT
               tp.school_id,
               t.route_id,
               (tp.device_ts AT TIME ZONE 'UTC')::date AS metric_date
             FROM telemetry_points tp
             LEFT JOIN trips t
               ON t.school_id = tp.school_id AND t.id = tp.trip_id
             WHERE tp.device_ts < $1
           ) sub`,
          [cutoffIso],
        );
        const boardingRes = await client.query<{ total: number }>(
          `SELECT COUNT(*)::int AS total
           FROM boarding_events
           WHERE device_ts < $1 AND location IS NOT NULL`,
          [cutoffIso],
        );

        return {
          purgedTelemetryPoints: tpRes.rows[0]?.total ?? 0,
          archivedMetricBuckets: bucketRes.rows[0]?.buckets ?? 0,
          scrubbedBoardingLocations: boardingRes.rows[0]?.total ?? 0,
        };
      },
    );

    const eligiblePartitions =
      options.dropExpiredPartitions === false
        ? []
        : await listExpiredPartitions(options.pool, cutoffDate);

    return {
      dryRun: true,
      retentionDays,
      cutoffIso,
      archivedMetricBuckets: counts.archivedMetricBuckets,
      purgedTelemetryPoints: counts.purgedTelemetryPoints,
      scrubbedBoardingLocations: counts.scrubbedBoardingLocations,
      droppedPartitions: eligiblePartitions,
      ensuredPartitions: [],
      auditLogId: null,
    };
  }

  const dmlSummary = await withPlatformAdminContext(
    options.pool,
    { userId: options.actorUserId },
    async (client) => {
      const archiveRes = await client.query<{ id: string }>(
        `WITH ordered_points AS (
           SELECT
             tp.school_id,
             t.route_id,
             (tp.device_ts AT TIME ZONE 'UTC')::date AS metric_date,
             tp.speed_kmh,
             tp.battery_pct,
             tp.panic_button_pressed,
             tp.location,
             LAG(tp.location) OVER (
               PARTITION BY tp.school_id, tp.bus_id, tp.trip_id
               ORDER BY tp.device_ts
             ) AS prev_location
           FROM telemetry_points tp
           LEFT JOIN trips t
             ON t.school_id = tp.school_id AND t.id = tp.trip_id
           WHERE tp.device_ts < $1
         ),
         aggregated AS (
           SELECT
             school_id,
             route_id,
             metric_date,
             COUNT(*)::int AS point_count,
             ROUND(AVG(speed_kmh)::numeric, 2) AS avg_speed_kmh,
             ROUND(MAX(speed_kmh)::numeric, 2) AS max_speed_kmh,
             COUNT(*) FILTER (WHERE speed_kmh > $2)::int AS overspeed_point_count,
             COUNT(*) FILTER (WHERE panic_button_pressed)::int AS panic_event_count,
             ROUND(AVG(battery_pct)::numeric, 2) AS avg_battery_pct,
             ROUND(
               COALESCE(
                 SUM(
                   CASE
                     WHEN prev_location IS NOT NULL THEN ST_Distance(prev_location, location) / 1000.0
                     ELSE 0
                   END
                 ),
                 0
               )::numeric,
               3
             ) AS approx_distance_km
           FROM ordered_points
           GROUP BY school_id, route_id, metric_date
         )
         INSERT INTO telemetry_route_metrics_daily (
           school_id,
           route_id,
           metric_date,
           point_count,
           avg_speed_kmh,
           max_speed_kmh,
           overspeed_point_count,
           panic_event_count,
           avg_battery_pct,
           approx_distance_km,
           archived_at
         )
         SELECT
           school_id,
           route_id,
           metric_date,
           point_count,
           avg_speed_kmh,
           max_speed_kmh,
           overspeed_point_count,
           panic_event_count,
           avg_battery_pct,
           approx_distance_km,
           now()
         FROM aggregated
         ON CONFLICT (school_id, route_id, metric_date)
         DO UPDATE SET
           point_count = telemetry_route_metrics_daily.point_count + EXCLUDED.point_count,
           avg_speed_kmh = ROUND(
             (
               (telemetry_route_metrics_daily.avg_speed_kmh * telemetry_route_metrics_daily.point_count)
               + (EXCLUDED.avg_speed_kmh * EXCLUDED.point_count)
             ) / NULLIF(telemetry_route_metrics_daily.point_count + EXCLUDED.point_count, 0),
             2
           ),
           max_speed_kmh = GREATEST(telemetry_route_metrics_daily.max_speed_kmh, EXCLUDED.max_speed_kmh),
           overspeed_point_count =
             telemetry_route_metrics_daily.overspeed_point_count + EXCLUDED.overspeed_point_count,
           panic_event_count =
             telemetry_route_metrics_daily.panic_event_count + EXCLUDED.panic_event_count,
           avg_battery_pct = COALESCE(
             EXCLUDED.avg_battery_pct,
             telemetry_route_metrics_daily.avg_battery_pct
           ),
           approx_distance_km =
             telemetry_route_metrics_daily.approx_distance_km + EXCLUDED.approx_distance_km,
           archived_at = now()
         RETURNING id`,
        [cutoffIso, overspeedKmh],
      );

      const deleteRes = await client.query('DELETE FROM telemetry_points WHERE device_ts < $1', [
        cutoffIso,
      ]);

      const scrubRes = await client.query(
        `UPDATE boarding_events
         SET location = NULL
         WHERE device_ts < $1 AND location IS NOT NULL`,
        [cutoffIso],
      );

      const archivedMetricBuckets = archiveRes.rowCount ?? archiveRes.rows.length;
      const purgedTelemetryPoints = deleteRes.rowCount ?? 0;
      const scrubbedBoardingLocations = scrubRes.rowCount ?? 0;

      const auditLogId = await appendAuditLog(client, {
        schoolId: null,
        actorUserId: options.actorUserId ?? null,
        actorRole: 'PLATFORM_ADMIN',
        action: 'TELEMETRY_RETENTION_PURGE',
        resourceType: 'telemetry_points',
        resourceId: cutoffIso,
        metadata: {
          retentionDays,
          cutoffIso,
          archivedMetricBuckets,
          purgedTelemetryPoints,
          scrubbedBoardingLocations,
        },
      });

      return {
        archivedMetricBuckets,
        purgedTelemetryPoints,
        scrubbedBoardingLocations,
        auditLogId,
      };
    },
  );

  // Partition DDL runs outside SET LOCAL ROLE safari_app so table owner privileges apply.
  const ensuredPartitions = await ensureTelemetryPartitions(options.pool, {
    referenceDate: options.referenceDate,
  });
  const droppedPartitions =
    options.dropExpiredPartitions === false
      ? []
      : await dropEmptyExpiredPartitions(options.pool, cutoffDate);

  options.logger?.info(
    {
      retentionDays,
      cutoffIso,
      archivedMetricBuckets: dmlSummary.archivedMetricBuckets,
      purgedTelemetryPoints: dmlSummary.purgedTelemetryPoints,
      scrubbedBoardingLocations: dmlSummary.scrubbedBoardingLocations,
      droppedPartitions,
      ensuredPartitions,
    },
    'Completed telemetry retention and purge job',
  );

  return {
    dryRun: false,
    retentionDays,
    cutoffIso,
    archivedMetricBuckets: dmlSummary.archivedMetricBuckets,
    purgedTelemetryPoints: dmlSummary.purgedTelemetryPoints,
    scrubbedBoardingLocations: dmlSummary.scrubbedBoardingLocations,
    droppedPartitions,
    ensuredPartitions,
    auditLogId: dmlSummary.auditLogId,
  };
}

export type DataSubjectType = 'STUDENT' | 'USER';

export interface AnonymizeDataSubjectOptions {
  readonly pool: Pool;
  readonly schoolId: string;
  readonly subjectType: DataSubjectType;
  readonly subjectId: string;
  readonly actorUserId: string;
  readonly actorRole: 'SCHOOL_ADMIN' | 'PLATFORM_ADMIN';
  readonly reason: string;
  readonly logger?: AppLogger;
}

export interface AnonymizeDataSubjectResult {
  readonly schoolId: string;
  readonly subjectType: DataSubjectType;
  readonly subjectId: string;
  readonly alreadyAnonymized: boolean;
  readonly revokedLinksCount: number;
  readonly cancelledAssignmentsCount: number;
  readonly scrubbedBoardingEventsCount: number;
  readonly auditLogId: string;
}

/**
 * Executes a privacy/data-subject anonymization workflow inside an RLS-scoped transaction,
 * preserving relational & audit integrity while wiping direct PII and revoking consent links.
 */
export async function anonymizeDataSubject(
  options: AnonymizeDataSubjectOptions,
): Promise<AnonymizeDataSubjectResult> {
  const schoolId = UuidSchema.parse(options.schoolId);
  const subjectId = UuidSchema.parse(options.subjectId);
  const actorUserId = UuidSchema.parse(options.actorUserId);
  const trimmedReason = options.reason.trim();

  if (trimmedReason.length < 3) {
    throw new ValidationError('Anonymization reason must be at least 3 characters');
  }

  const execute = async (client: Queryable): Promise<AnonymizeDataSubjectResult> => {
    const shortToken = subjectId.replace(/-/g, '').slice(0, 12);

    if (options.subjectType === 'STUDENT') {
      const existing = await client.query<{ anonymized_at: Date | null }>(
        'SELECT anonymized_at FROM students WHERE school_id = $1 AND id = $2 FOR UPDATE',
        [schoolId, subjectId],
      );
      const studentRow = existing.rows[0];
      if (!studentRow) {
        throw new NotFoundError('Student', subjectId, { tenantId: schoolId });
      }

      const alreadyAnonymized = studentRow.anonymized_at !== null;
      await client.query(
        `UPDATE students
         SET
           student_code = $3,
           display_name = 'Anonymized Student',
           grade_level = NULL,
           rfid_tag_hash = NULL,
           is_active = false,
           anonymized_at = COALESCE(anonymized_at, now()),
           updated_at = now()
         WHERE school_id = $1 AND id = $2`,
        [schoolId, subjectId, `ANON-${shortToken}`],
      );

      const linkRes = await client.query(
        `UPDATE guardian_student_links
         SET
           consent_status = 'REVOKED',
           consent_revoked_at = COALESCE(consent_revoked_at, now()),
           consent_updated_at = now()
         WHERE school_id = $1 AND student_id = $2 AND consent_status <> 'REVOKED'`,
        [schoolId, subjectId],
      );

      const assignRes = await client.query(
        `UPDATE trip_student_assignments
         SET status = 'CANCELLED'
         WHERE school_id = $1 AND student_id = $2 AND status = 'ASSIGNED'`,
        [schoolId, subjectId],
      );

      const boardingRes = await client.query(
        `UPDATE boarding_events
         SET
           location = NULL,
           override_reason = CASE
             WHEN override_flag THEN '[REDACTED BY PRIVACY REQUEST]'
             ELSE NULL
           END
         WHERE school_id = $1 AND student_id = $2
           AND (location IS NOT NULL OR (override_flag AND override_reason <> '[REDACTED BY PRIVACY REQUEST]'))`,
        [schoolId, subjectId],
      );

      const revokedLinksCount = linkRes.rowCount ?? 0;
      const cancelledAssignmentsCount = assignRes.rowCount ?? 0;
      const scrubbedBoardingEventsCount = boardingRes.rowCount ?? 0;

      const auditLogId = await appendAuditLog(client, {
        schoolId,
        actorUserId,
        actorRole: options.actorRole,
        action: 'DATA_SUBJECT_ANONYMIZED',
        resourceType: 'student',
        resourceId: subjectId,
        metadata: {
          alreadyAnonymized,
          revokedLinksCount,
          cancelledAssignmentsCount,
          scrubbedBoardingEventsCount,
          reason: trimmedReason,
        },
      });

      return {
        schoolId,
        subjectType: 'STUDENT',
        subjectId,
        alreadyAnonymized,
        revokedLinksCount,
        cancelledAssignmentsCount,
        scrubbedBoardingEventsCount,
        auditLogId,
      };
    }

    // USER anonymization
    const existingUser = await client.query<{ anonymized_at: Date | null }>(
      'SELECT anonymized_at FROM users WHERE school_id = $1 AND id = $2 FOR UPDATE',
      [schoolId, subjectId],
    );
    const userRow = existingUser.rows[0];
    if (!userRow) {
      throw new NotFoundError('User', subjectId, { tenantId: schoolId });
    }

    const alreadyAnonymized = userRow.anonymized_at !== null;
    await client.query(
      `UPDATE users
       SET
         email = NULL,
         phone_e164 = NULL,
         full_name = $3,
         external_auth_id = NULL,
         password_hash = NULL,
         is_active = false,
         anonymized_at = COALESCE(anonymized_at, now()),
         updated_at = now()
       WHERE school_id = $1 AND id = $2`,
      [schoolId, subjectId, `Anonymized User ${shortToken}`],
    );

    const linkRes = await client.query(
      `UPDATE guardian_student_links
       SET
         consent_status = 'REVOKED',
         consent_revoked_at = COALESCE(consent_revoked_at, now()),
         consent_updated_at = now()
       WHERE school_id = $1 AND guardian_user_id = $2 AND consent_status <> 'REVOKED'`,
      [schoolId, subjectId],
    );

    const boardingRes = await client.query(
      `UPDATE boarding_events
       SET location = NULL
       WHERE school_id = $1 AND actor_user_id = $2 AND location IS NOT NULL`,
      [schoolId, subjectId],
    );

    const revokedLinksCount = linkRes.rowCount ?? 0;
    const scrubbedBoardingEventsCount = boardingRes.rowCount ?? 0;

    const auditLogId = await appendAuditLog(client, {
      schoolId,
      actorUserId,
      actorRole: options.actorRole,
      action: 'DATA_SUBJECT_ANONYMIZED',
      resourceType: 'user',
      resourceId: subjectId,
      metadata: {
        alreadyAnonymized,
        revokedLinksCount,
        scrubbedBoardingEventsCount,
        reason: trimmedReason,
      },
    });

    return {
      schoolId,
      subjectType: 'USER',
      subjectId,
      alreadyAnonymized,
      revokedLinksCount,
      cancelledAssignmentsCount: 0,
      scrubbedBoardingEventsCount,
      auditLogId,
    };
  };

  const result =
    options.actorRole === 'PLATFORM_ADMIN'
      ? await withPlatformAdminContext(options.pool, { userId: actorUserId }, execute)
      : await withTenantContext(
          options.pool,
          { schoolId, role: options.actorRole, userId: actorUserId },
          execute,
        );

  options.logger?.info(
    {
      schoolId,
      subjectType: options.subjectType,
      subjectId,
      alreadyAnonymized: result.alreadyAnonymized,
      revokedLinksCount: result.revokedLinksCount,
      cancelledAssignmentsCount: result.cancelledAssignmentsCount,
      scrubbedBoardingEventsCount: result.scrubbedBoardingEventsCount,
    },
    'Completed data-subject anonymization workflow',
  );

  return result;
}
