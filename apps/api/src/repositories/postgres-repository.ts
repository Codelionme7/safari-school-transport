import {
  type AuthPrincipalScopes,
  type NewRefreshTokenRecord,
  type RawAttendantRosterSource,
  type RawDriverHudSource,
  type RawParentTripRecord,
  type RefreshTokenRecord,
  type TokenSessionStore,
  hashPassword,
  projectPlatformHealthMetricsDto,
  projectSchoolAdminAuditLogsDto,
  projectSchoolAdminFleetDto,
  projectSchoolAdminRosterDto,
  verifyPassword,
} from '@repo/auth';
import {
  type Queryable,
  appendAuditLog,
  withPlatformAdminContext,
  withTenantContext,
} from '@repo/db';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@repo/errors';
import {
  type ParentStudentLiveScope,
  mapBoardingActionToStudentStatus,
  resolveOfflineBoardingState,
} from '@repo/notifications';
import {
  type AccessTokenClaims,
  type BoardingConfirmationReceipt,
  BoardingConfirmationReceiptSchema,
  type ConsentStatus,
  type DbUserRole,
  type EffectiveStudentBoardingStatus,
  type OfflineBoardingBatchResponse,
  OfflineBoardingBatchResponseSchema,
  type OfflineBoardingConfirmation,
  type PlatformHealthMetricsResponse,
  type RecordBoardingRequest,
  type RecordBoardingResponse,
  RecordBoardingResponseSchema,
  type SchoolAdminAuditLogsResponse,
  type SchoolAdminFleetResponse,
  type SchoolAdminRosterResponse,
} from '@repo/types';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { GatewayRepository, PasswordLoginInput } from './gateway-repository.js';

interface DbRefreshRow {
  id: string;
  family_id: string;
  user_id: string;
  school_id: string | null;
  role: DbUserRole;
  token_hash: string;
  expires_at: Date;
  consumed_at: Date | null;
  replaced_by_id: string | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

function mapRefreshRow(row: DbRefreshRow): RefreshTokenRecord {
  return {
    id: row.id,
    familyId: row.family_id,
    userId: row.user_id,
    schoolId: row.school_id,
    role: row.role,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    replacedById: row.replaced_by_id,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
  };
}

/**
 * Production PostgreSQL + optional Redis JTI denylist backing store for OAuth2 sessions.
 */
export class PostgresTokenSessionStore implements TokenSessionStore {
  private readonly fallbackRevokedJtis = new Map<string, number>();

  constructor(
    private readonly pool: Pool,
    private readonly redis?: Redis,
    private readonly jtiKeyPrefix = 'safari:jti:revoked:',
  ) {}

  public async createRefreshToken(record: NewRefreshTokenRecord): Promise<void> {
    await withPlatformAdminContext(this.pool, { userId: record.userId }, async (client) => {
      await client.query(
        `INSERT INTO refresh_tokens (
           id, family_id, user_id, school_id, role, token_hash, expires_at
         ) VALUES ($1, $2, $3, $4, $5::user_role, $6, $7)`,
        [
          record.id,
          record.familyId,
          record.userId,
          record.schoolId,
          record.role,
          record.tokenHash,
          record.expiresAt.toISOString(),
        ],
      );
    });
  }

  public async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    return withPlatformAdminContext(this.pool, {}, async (client) => {
      const res = await client.query<DbRefreshRow>(
        `SELECT
           id, family_id, user_id, school_id, role, token_hash,
           expires_at, consumed_at, replaced_by_id, revoked_at, revoke_reason
         FROM refresh_tokens
         WHERE token_hash = $1`,
        [tokenHash],
      );
      const row = res.rows[0];
      return row ? mapRefreshRow(row) : null;
    });
  }

  public async consumeAndReplaceRefreshToken(params: {
    oldTokenId: string;
    newRecord: NewRefreshTokenRecord;
    consumedAt: Date;
  }): Promise<boolean> {
    return withPlatformAdminContext(
      this.pool,
      { userId: params.newRecord.userId },
      async (client) => {
        const lockRes = await client.query<{
          consumed_at: Date | null;
          revoked_at: Date | null;
        }>('SELECT consumed_at, revoked_at FROM refresh_tokens WHERE id = $1 FOR UPDATE', [
          params.oldTokenId,
        ]);
        const locked = lockRes.rows[0];
        if (!locked || locked.consumed_at !== null || locked.revoked_at !== null) {
          return false;
        }

        await client.query(
          `INSERT INTO refresh_tokens (
             id, family_id, user_id, school_id, role, token_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5::user_role, $6, $7)`,
          [
            params.newRecord.id,
            params.newRecord.familyId,
            params.newRecord.userId,
            params.newRecord.schoolId,
            params.newRecord.role,
            params.newRecord.tokenHash,
            params.newRecord.expiresAt.toISOString(),
          ],
        );

        await client.query(
          `UPDATE refresh_tokens
           SET consumed_at = $2, replaced_by_id = $3
           WHERE id = $1`,
          [params.oldTokenId, params.consumedAt.toISOString(), params.newRecord.id],
        );
        return true;
      },
    );
  }

  public async revokeFamily(familyId: string, reason: string, revokedAt: Date): Promise<number> {
    return withPlatformAdminContext(this.pool, {}, async (client) => {
      const res = await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = $2, revoke_reason = $3
         WHERE family_id = $1 AND revoked_at IS NULL`,
        [familyId, revokedAt.toISOString(), reason],
      );
      return res.rowCount ?? 0;
    });
  }

  public async revokeAllForUser(userId: string, reason: string, revokedAt: Date): Promise<number> {
    return withPlatformAdminContext(this.pool, { userId }, async (client) => {
      const res = await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = $2, revoke_reason = $3
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId, revokedAt.toISOString(), reason],
      );
      return res.rowCount ?? 0;
    });
  }

  public async revokeAccessTokenJti(jti: string, expiresAtEpochSeconds: number): Promise<void> {
    const ttlSeconds = Math.max(1, expiresAtEpochSeconds - Math.floor(Date.now() / 1000));
    if (this.redis) {
      await this.redis.set(`${this.jtiKeyPrefix}${jti}`, '1', 'EX', ttlSeconds);
      return;
    }
    this.fallbackRevokedJtis.set(jti, expiresAtEpochSeconds);
  }

  public async isAccessTokenRevoked(jti: string): Promise<boolean> {
    if (this.redis) {
      const exists = await this.redis.exists(`${this.jtiKeyPrefix}${jti}`);
      return exists === 1;
    }

    const exp = this.fallbackRevokedJtis.get(jti);
    if (exp === undefined) return false;
    if (exp <= Math.floor(Date.now() / 1000)) {
      this.fallbackRevokedJtis.delete(jti);
      return false;
    }
    return true;
  }
}

export class PostgresGatewayRepository implements GatewayRepository {
  private dummyPasswordHashPromise: Promise<string> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly apiKeyPepper: string,
  ) {}

  private getDummyPasswordHash(): Promise<string> {
    if (!this.dummyPasswordHashPromise) {
      this.dummyPasswordHashPromise = hashPassword('dummy-timing-shield-pass', this.apiKeyPepper);
    }
    return this.dummyPasswordHashPromise;
  }

  private async loadScopesWithClient(
    client: Queryable,
    userId: string,
    role: DbUserRole,
    schoolId: string | null,
  ): Promise<AuthPrincipalScopes> {
    if (!schoolId || role === 'PLATFORM_ADMIN' || role === 'SCHOOL_ADMIN') {
      return {
        userId,
        role,
        schoolId,
        assignedRouteIds: [],
        assignedBusIds: [],
        consentedStudentIds: [],
      };
    }

    if (role === 'PARENT') {
      const links = await client.query<{ student_id: string }>(
        `SELECT student_id
         FROM guardian_student_links
         WHERE school_id = $1 AND guardian_user_id = $2 AND consent_status = 'GRANTED'`,
        [schoolId, userId],
      );
      return {
        userId,
        role,
        schoolId,
        consentedStudentIds: links.rows.map((r) => r.student_id),
      };
    }

    const column = role === 'DRIVER' ? 'driver_user_id' : 'attendant_user_id';
    const trips = await client.query<{ route_id: string; bus_id: string }>(
      `SELECT DISTINCT route_id, bus_id
       FROM trips
       WHERE school_id = $1
         AND ${column} = $2
         AND status IN ('SCHEDULED', 'IN_PROGRESS', 'EMERGENCY_HALTED')`,
      [schoolId, userId],
    );

    return {
      userId,
      role,
      schoolId,
      assignedRouteIds: Array.from(new Set(trips.rows.map((r) => r.route_id))),
      assignedBusIds: Array.from(new Set(trips.rows.map((r) => r.bus_id))),
    };
  }

  public async authenticateWithPassword(input: PasswordLoginInput): Promise<AuthPrincipalScopes> {
    const dummyHash = await this.getDummyPasswordHash();

    return withPlatformAdminContext(this.pool, {}, async (client) => {
      const query = input.schoolSlug
        ? await client.query<{
            id: string;
            school_id: string | null;
            role: DbUserRole;
            password_hash: string | null;
            is_active: boolean;
          }>(
            `SELECT u.id, u.school_id, u.role, u.password_hash, u.is_active
             FROM users u
             JOIN schools s ON s.id = u.school_id
             WHERE s.slug = $1
               AND s.status = 'ACTIVE'
               AND lower(u.email) = lower($2)
               AND u.anonymized_at IS NULL
             LIMIT 1`,
            [input.schoolSlug, input.email],
          )
        : await client.query<{
            id: string;
            school_id: string | null;
            role: DbUserRole;
            password_hash: string | null;
            is_active: boolean;
          }>(
            `SELECT id, school_id, role, password_hash, is_active
             FROM users
             WHERE role = 'PLATFORM_ADMIN'
               AND school_id IS NULL
               AND lower(email) = lower($1)
               AND anonymized_at IS NULL
             LIMIT 1`,
            [input.email],
          );

      const user = query.rows[0];
      if (!user || !user.password_hash) {
        await verifyPassword(input.password, dummyHash, this.apiKeyPepper);
        throw new UnauthorizedError('Invalid email or password');
      }

      const valid = await verifyPassword(input.password, user.password_hash, this.apiKeyPepper);
      if (!valid || !user.is_active) {
        await appendAuditLog(client, {
          schoolId: user.school_id,
          actorUserId: user.id,
          actorRole: user.role,
          action: 'AUTH_LOGIN_FAILED',
          resourceType: 'user',
          resourceId: user.id,
          metadata: { reason: !valid ? 'bad_password' : 'inactive_account' },
        });
        throw new UnauthorizedError('Invalid email or password');
      }

      const scopes = await this.loadScopesWithClient(client, user.id, user.role, user.school_id);
      await appendAuditLog(client, {
        schoolId: user.school_id,
        actorUserId: user.id,
        actorRole: user.role,
        action: 'AUTH_TOKEN_ISSUED',
        resourceType: 'user',
        resourceId: user.id,
        metadata: { grantType: 'password' },
      });

      return scopes;
    });
  }

  public async resolvePrincipalScopes(
    userId: string,
    schoolId: string | null,
  ): Promise<AuthPrincipalScopes | null> {
    return withPlatformAdminContext(this.pool, { userId }, async (client) => {
      const userRes = await client.query<{
        id: string;
        school_id: string | null;
        role: DbUserRole;
        is_active: boolean;
        anonymized_at: Date | null;
      }>(
        `SELECT id, school_id, role, is_active, anonymized_at
         FROM users
         WHERE id = $1 AND ($2::uuid IS NULL OR school_id = $2::uuid)`,
        [userId, schoolId],
      );

      const user = userRes.rows[0];
      if (!user || !user.is_active || user.anonymized_at !== null) {
        return null;
      }

      return this.loadScopesWithClient(client, user.id, user.role, user.school_id);
    });
  }

  public async recordSecurityAudit(entry: {
    schoolId: string | null;
    actorUserId: string | null;
    actorRole: DbUserRole;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await withPlatformAdminContext(
      this.pool,
      { userId: entry.actorUserId ?? undefined },
      async (client) => {
        await appendAuditLog(client, entry);
      },
    );
  }

  public async handleRefreshReuseDetected(record: RefreshTokenRecord): Promise<void> {
    await this.recordSecurityAudit({
      schoolId: record.schoolId,
      actorUserId: record.userId,
      actorRole: record.role,
      action: 'REFRESH_TOKEN_REUSE_DETECTED',
      resourceType: 'refresh_token_family',
      resourceId: record.familyId,
      metadata: { compromisedTokenId: record.id },
    });
  }

  public async getParentActiveTrips(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<{ rows: RawParentTripRecord[]; liveConsentedStudentIds: Set<string> }> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'PARENT', userId: actor.sub },
      async (client) => {
        const consentRes = await client.query<{ student_id: string }>(
          `SELECT student_id
           FROM guardian_student_links
           WHERE school_id = $1 AND guardian_user_id = $2 AND consent_status = 'GRANTED'`,
          [actor.school_id, actor.sub],
        );
        const liveConsentedStudentIds = new Set(consentRes.rows.map((r) => r.student_id));

        const res = await client.query<{
          student_id: string;
          display_name: string;
          consent_status: ConsentStatus;
          trip_id: string;
          trip_status: 'SCHEDULED' | 'IN_PROGRESS' | 'EMERGENCY_HALTED';
          stop_id: string;
          stop_name: string;
          sequence_order: number;
          scheduled_offset_minutes: number;
          distance_meters: number | null;
          speed_kmh: string | null;
          assignment_status: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION';
          device_ts: Date | null;
        }>(
          `SELECT
             s.id AS student_id,
             s.display_name,
             gsl.consent_status,
             t.id AS trip_id,
             t.status AS trip_status,
             rs.id AS stop_id,
             rs.name AS stop_name,
             rs.sequence_order,
             rs.scheduled_offset_minutes,
             CASE
               WHEN latest_tp.location IS NOT NULL
               THEN ST_Distance(latest_tp.location, rs.location)
               ELSE NULL
             END AS distance_meters,
             latest_tp.speed_kmh::text AS speed_kmh,
             tsa.status AS assignment_status,
             latest_tp.device_ts
           FROM guardian_student_links gsl
           JOIN students s
             ON s.school_id = gsl.school_id AND s.id = gsl.student_id
           JOIN trip_student_assignments tsa
             ON tsa.school_id = s.school_id AND tsa.student_id = s.id
           JOIN trips t
             ON t.school_id = tsa.school_id AND t.id = tsa.trip_id
           JOIN route_stops rs
             ON rs.school_id = t.school_id
            AND rs.id = COALESCE(tsa.pickup_stop_id, tsa.dropoff_stop_id)
           LEFT JOIN LATERAL (
             SELECT tp.location, tp.speed_kmh, tp.device_ts
             FROM telemetry_points tp
             WHERE tp.school_id = t.school_id AND tp.bus_id = t.bus_id
             ORDER BY tp.device_ts DESC
             LIMIT 1
           ) latest_tp ON true
           WHERE gsl.school_id = $1
             AND gsl.guardian_user_id = $2
             AND gsl.consent_status = 'GRANTED'
             AND s.is_active = true
             AND s.anonymized_at IS NULL
             AND tsa.status IN ('ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'EXCEPTION')
             AND t.status IN ('SCHEDULED', 'IN_PROGRESS', 'EMERGENCY_HALTED')
           ORDER BY s.display_name ASC`,
          [actor.school_id, actor.sub],
        );

        await appendAuditLog(client, {
          schoolId: actor.school_id,
          actorUserId: actor.sub,
          actorRole: 'PARENT',
          action: 'PARENT_ACTIVE_TRIPS_VIEWED',
          resourceType: 'guardian_trips',
          resourceId: actor.sub,
          metadata: { returnedCount: res.rows.length },
        });

        const rows: RawParentTripRecord[] = res.rows.map((r) => ({
          studentId: r.student_id,
          studentDisplayName: r.display_name,
          consentStatus: r.consent_status,
          tripId: r.trip_id,
          tripStatus: r.trip_status,
          stopId: r.stop_id,
          stopName: r.stop_name,
          stopSequenceOrder: r.sequence_order,
          stopScheduledOffsetMinutes: r.scheduled_offset_minutes,
          distanceToStopMeters: r.distance_meters !== null ? Number(r.distance_meters) : null,
          latestSpeedKmh: r.speed_kmh !== null ? Number(r.speed_kmh) : null,
          boardingStatus: r.assignment_status,
          lastTelemetryAt: r.device_ts,
        }));

        return { rows, liveConsentedStudentIds };
      },
    );
  }

  public async getDriverHud(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<RawDriverHudSource | null> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'DRIVER', userId: actor.sub },
      async (client) => {
        const tripRes = await client.query<{
          trip_id: string;
          trip_status: 'SCHEDULED' | 'IN_PROGRESS' | 'EMERGENCY_HALTED';
          bus_id: string;
          registration_number: string;
          fleet_code: string;
          capacity: number;
          route_id: string;
          route_name: string;
          direction: 'MORNING' | 'AFTERNOON' | 'SPECIAL';
        }>(
          `SELECT
             t.id AS trip_id,
             t.status AS trip_status,
             b.id AS bus_id,
             b.registration_number,
             b.fleet_code,
             b.capacity,
             r.id AS route_id,
             r.name AS route_name,
             r.direction
           FROM trips t
           JOIN buses b ON b.school_id = t.school_id AND b.id = t.bus_id
           JOIN routes r ON r.school_id = t.school_id AND r.id = t.route_id
           WHERE t.school_id = $1
             AND t.driver_user_id = $2
             AND t.status IN ('IN_PROGRESS', 'SCHEDULED', 'EMERGENCY_HALTED')
           ORDER BY CASE WHEN t.status = 'IN_PROGRESS' THEN 0 ELSE 1 END,
                    t.scheduled_departure_at ASC
           LIMIT 1`,
          [actor.school_id, actor.sub],
        );

        const trip = tripRes.rows[0];
        if (!trip) {
          return null;
        }

        const stopsRes = await client.query<{
          stop_id: string;
          stop_name: string;
          sequence_order: number;
          scheduled_offset_minutes: number;
          geofence_radius_meters: string;
          expected_count: number;
        }>(
          `SELECT
             rs.id AS stop_id,
             rs.name AS stop_name,
             rs.sequence_order,
             rs.scheduled_offset_minutes,
             rs.geofence_radius_meters::text AS geofence_radius_meters,
             COUNT(tsa.id) FILTER (WHERE tsa.status = 'ASSIGNED')::int AS expected_count
           FROM route_stops rs
           LEFT JOIN trip_student_assignments tsa
             ON tsa.school_id = rs.school_id
            AND tsa.trip_id = $2
            AND (tsa.pickup_stop_id = rs.id OR tsa.dropoff_stop_id = rs.id)
           WHERE rs.school_id = $1 AND rs.route_id = $3
           GROUP BY rs.id, rs.name, rs.sequence_order, rs.scheduled_offset_minutes, rs.geofence_radius_meters
           ORDER BY rs.sequence_order ASC`,
          [actor.school_id, trip.trip_id, trip.route_id],
        );

        return {
          tripId: trip.trip_id,
          tripStatus: trip.trip_status,
          busId: trip.bus_id,
          registrationNumber: trip.registration_number,
          fleetCode: trip.fleet_code,
          capacity: trip.capacity,
          routeId: trip.route_id,
          routeName: trip.route_name,
          direction: trip.direction,
          stops: stopsRes.rows.map((s) => ({
            stopId: s.stop_id,
            stopName: s.stop_name,
            sequenceOrder: s.sequence_order,
            scheduledOffsetMinutes: s.scheduled_offset_minutes,
            geofenceRadiusMeters: Number(s.geofence_radius_meters),
            expectedBoardingsCount: s.expected_count,
          })),
        };
      },
    );
  }

  public async getAttendantTripRoster(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
  ): Promise<RawAttendantRosterSource> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'ATTENDANT', userId: actor.sub },
      async (client) => {
        const tripRes = await client.query<{
          id: string;
          route_id: string;
          route_name: string;
          status: 'SCHEDULED' | 'IN_PROGRESS';
        }>(
          `SELECT t.id, t.route_id, r.name AS route_name, t.status
           FROM trips t
           JOIN routes r ON r.school_id = t.school_id AND r.id = t.route_id
           WHERE t.school_id = $1
             AND t.id = $2
             AND t.attendant_user_id = $3
             AND t.status IN ('SCHEDULED', 'IN_PROGRESS')`,
          [actor.school_id, tripId, actor.sub],
        );

        const trip = tripRes.rows[0];
        if (!trip) {
          throw new ForbiddenError(
            'Attendant is only permitted to access rosters for their own active or scheduled trips',
          );
        }

        const stopsRes = await client.query<{
          id: string;
          name: string;
          sequence_order: number;
          scheduled_offset_minutes: number;
        }>(
          `SELECT id, name, sequence_order, scheduled_offset_minutes
           FROM route_stops
           WHERE school_id = $1 AND route_id = $2
           ORDER BY sequence_order ASC`,
          [actor.school_id, trip.route_id],
        );

        const rosterRes = await client.query<{
          student_id: string;
          student_code: string;
          display_name: string;
          grade_level: string | null;
          pickup_stop_id: string | null;
          dropoff_stop_id: string | null;
          status: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION' | 'CANCELLED';
        }>(
          `SELECT
             s.id AS student_id,
             s.student_code,
             s.display_name,
             s.grade_level,
             tsa.pickup_stop_id,
             tsa.dropoff_stop_id,
             tsa.status
           FROM trip_student_assignments tsa
           JOIN students s ON s.school_id = tsa.school_id AND s.id = tsa.student_id
           WHERE tsa.school_id = $1
             AND tsa.trip_id = $2
             AND s.anonymized_at IS NULL
           ORDER BY s.display_name ASC`,
          [actor.school_id, trip.id],
        );

        await appendAuditLog(client, {
          schoolId: actor.school_id,
          actorUserId: actor.sub,
          actorRole: 'ATTENDANT',
          action: 'ATTENDANT_ROSTER_VIEWED',
          resourceType: 'trip',
          resourceId: trip.id,
          metadata: { studentCount: rosterRes.rows.length },
        });

        return {
          tripId: trip.id,
          routeId: trip.route_id,
          routeName: trip.route_name,
          tripStatus: trip.status,
          stops: stopsRes.rows.map((s) => ({
            stopId: s.id,
            stopName: s.name,
            sequenceOrder: s.sequence_order,
            scheduledOffsetMinutes: s.scheduled_offset_minutes,
          })),
          students: rosterRes.rows.map((st) => ({
            studentId: st.student_id,
            studentCode: st.student_code,
            displayName: st.display_name,
            gradeLevel: st.grade_level,
            pickupStopId: st.pickup_stop_id,
            dropoffStopId: st.dropoff_stop_id,
            assignmentStatus: st.status,
          })),
        };
      },
    );
  }

  public async recordBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
    input: RecordBoardingRequest,
  ): Promise<RecordBoardingResponse> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'ATTENDANT', userId: actor.sub },
      async (client) => {
        const tripRes = await client.query<{ bus_id: string }>(
          `SELECT bus_id
           FROM trips
           WHERE school_id = $1
             AND id = $2
             AND attendant_user_id = $3
             AND status IN ('SCHEDULED', 'IN_PROGRESS')`,
          [actor.school_id, tripId, actor.sub],
        );
        const trip = tripRes.rows[0];
        if (!trip) {
          throw new ForbiddenError('Attendant is not assigned to this active or scheduled trip');
        }

        const assignedRes = await client.query<{ id: string }>(
          `SELECT id
           FROM trip_student_assignments
           WHERE school_id = $1 AND trip_id = $2 AND student_id = $3`,
          [actor.school_id, tripId, input.studentId],
        );
        if (!assignedRes.rows[0]) {
          throw new NotFoundError('TripStudentAssignment', input.studentId, {
            tenantId: actor.school_id,
          });
        }

        const hasCoords = input.location !== undefined;
        const insertRes = await client.query<{ id: string; server_ts: Date }>(
          `INSERT INTO boarding_events (
             school_id, trip_id, bus_id, student_id, stop_id, actor_user_id,
             idempotency_key, action, verification_method, verified, override_flag,
             override_reason, location, device_ts
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11,
             $12,
             CASE WHEN $13::boolean THEN ST_SetSRID(ST_MakePoint($14::double precision, $15::double precision), 4326)::geography ELSE NULL END,
             $16
           )
           ON CONFLICT (school_id, idempotency_key) DO NOTHING
           RETURNING id, server_ts`,
          [
            actor.school_id,
            tripId,
            trip.bus_id,
            input.studentId,
            input.stopId ?? null,
            actor.sub,
            input.idempotencyKey,
            input.action,
            input.verificationMethod,
            input.verified,
            input.overrideFlag,
            input.overrideReason ?? null,
            hasCoords,
            input.location?.lng ?? 0,
            input.location?.lat ?? 0,
            input.deviceTs,
          ],
        );

        let boardingEventId: string;
        let serverTs: Date;
        let deduplicated = false;

        if (insertRes.rows[0]) {
          boardingEventId = insertRes.rows[0].id;
          serverTs = insertRes.rows[0].server_ts;

          const nextAssignmentStatus = mapBoardingActionToStudentStatus(input.action);
          await client.query(
            `UPDATE trip_student_assignments
             SET
               status = $4::varchar,
               last_event_device_ts = GREATEST(COALESCE(last_event_device_ts, $5::timestamptz), $5::timestamptz),
               last_boarding_event_id = $6::uuid
             WHERE school_id = $1::uuid AND trip_id = $2::uuid AND student_id = $3::uuid`,
            [
              actor.school_id,
              tripId,
              input.studentId,
              nextAssignmentStatus,
              input.deviceTs,
              boardingEventId,
            ],
          );

          await appendAuditLog(client, {
            schoolId: actor.school_id,
            actorUserId: actor.sub,
            actorRole: 'ATTENDANT',
            action: input.overrideFlag ? 'BOARDING_OVERRIDE_RECORDED' : 'BOARDING_EVENT_RECORDED',
            resourceType: 'boarding_event',
            resourceId: boardingEventId,
            metadata: {
              tripId,
              studentId: input.studentId,
              boardingAction: input.action,
              verificationMethod: input.verificationMethod,
              overrideFlag: input.overrideFlag,
            },
          });
        } else {
          deduplicated = true;
          const existing = await client.query<{ id: string; server_ts: Date }>(
            `SELECT id, server_ts
             FROM boarding_events
             WHERE school_id = $1 AND idempotency_key = $2`,
            [actor.school_id, input.idempotencyKey],
          );
          const found = existing.rows[0];
          if (!found) {
            throw new NotFoundError('BoardingEvent', input.idempotencyKey);
          }
          boardingEventId = found.id;
          serverTs = found.server_ts;
        }

        return RecordBoardingResponseSchema.parse({
          boardingEventId,
          tripId,
          studentId: input.studentId,
          action: input.action,
          verified: input.verified,
          overrideFlag: input.overrideFlag,
          serverTs: serverTs.toISOString(),
          deduplicated,
        });
      },
    );
  }

  private async confirmSingleOfflineEventInTx(
    client: Queryable,
    actor: AccessTokenClaims & { school_id: string },
    input: OfflineBoardingConfirmation,
  ): Promise<BoardingConfirmationReceipt> {
    const tripRes = await client.query<{ bus_id: string }>(
      `SELECT bus_id
       FROM trips
       WHERE school_id = $1::uuid
         AND id = $2::uuid
         AND attendant_user_id = $3::uuid
         AND status IN ('SCHEDULED', 'IN_PROGRESS')`,
      [actor.school_id, input.trip_id, actor.sub],
    );
    const trip = tripRes.rows[0];
    if (!trip) {
      throw new ForbiddenError('Attendant is not assigned to this active or scheduled trip');
    }

    const assignedRes = await client.query<{
      status: EffectiveStudentBoardingStatus;
      last_event_device_ts: Date | string | null;
      last_idem_key: string | null;
    }>(
      `SELECT
         tsa.status,
         tsa.last_event_device_ts,
         be.idempotency_key AS last_idem_key
       FROM trip_student_assignments tsa
       LEFT JOIN boarding_events be
         ON be.school_id = tsa.school_id AND be.id = tsa.last_boarding_event_id
       WHERE tsa.school_id = $1::uuid
         AND tsa.trip_id = $2::uuid
         AND tsa.student_id = $3::uuid
       FOR UPDATE OF tsa`,
      [actor.school_id, input.trip_id, input.student_id],
    );
    const assignment = assignedRes.rows[0];
    if (!assignment) {
      throw new NotFoundError('TripStudentAssignment', input.student_id, {
        tenantId: actor.school_id,
      });
    }

    // Check existing idempotency_key first for deterministic offline replay
    const existingRes = await client.query<{
      id: string;
      device_ts: Date | string;
      server_ts: Date | string;
      superseded_by_newer: boolean;
      clock_skew_clamped: boolean;
    }>(
      `SELECT id, device_ts, server_ts, superseded_by_newer, clock_skew_clamped
       FROM boarding_events
       WHERE school_id = $1::uuid AND idempotency_key = $2::varchar`,
      [actor.school_id, input.idempotency_key],
    );
    const existing = existingRes.rows[0];

    if (existing) {
      const existingServerIso =
        existing.server_ts instanceof Date
          ? existing.server_ts.toISOString()
          : new Date(existing.server_ts).toISOString();
      const existingDeviceIso =
        existing.device_ts instanceof Date
          ? existing.device_ts.toISOString()
          : new Date(existing.device_ts).toISOString();

      await appendAuditLog(client, {
        schoolId: actor.school_id,
        actorUserId: actor.sub,
        actorRole: 'ATTENDANT',
        action: 'BOARDING_SYNC_DUPLICATE_REPLAY',
        resourceType: 'boarding_event',
        resourceId: existing.id,
        metadata: {
          tripId: input.trip_id,
          studentId: input.student_id,
          idempotencyKey: input.idempotency_key,
          eventType: input.event_type,
        },
      });

      return BoardingConfirmationReceiptSchema.parse({
        boarding_event_id: existing.id,
        idempotency_key: input.idempotency_key,
        trip_id: input.trip_id,
        student_id: input.student_id,
        event_type: input.event_type,
        effective_student_status: assignment.status,
        applied_to_current_state: !existing.superseded_by_newer,
        superseded_by_newer_event: existing.superseded_by_newer,
        clock_skew_clamped: existing.clock_skew_clamped,
        device_ts: existingDeviceIso,
        server_ts: existingServerIso,
        deduplicated: true,
      });
    }

    const serverNowRes = await client.query<{ now_ts: Date }>('SELECT now() AS now_ts');
    const serverNowIso = (serverNowRes.rows[0]?.now_ts ?? new Date()).toISOString();
    const prevDeviceIso =
      assignment.last_event_device_ts instanceof Date
        ? assignment.last_event_device_ts.toISOString()
        : typeof assignment.last_event_device_ts === 'string'
          ? new Date(assignment.last_event_device_ts).toISOString()
          : null;

    const resolution = resolveOfflineBoardingState({
      incomingIdempotencyKey: input.idempotency_key,
      incomingAction: input.event_type,
      incomingDeviceTs: input.device_ts,
      serverTs: serverNowIso,
      currentStatus: assignment.status,
      currentLastDeviceTs: prevDeviceIso,
      currentLastIdempotencyKey: assignment.last_idem_key,
    });

    const hasCoords = input.location !== undefined;
    const insertRes = await client.query<{ id: string; server_ts: Date }>(
      `INSERT INTO boarding_events (
         school_id, trip_id, bus_id, student_id, stop_id, actor_user_id,
         idempotency_key, action, verification_method, verified, override_flag,
         override_reason, location, device_ts, server_ts,
         exception_code, exception_notes, superseded_by_newer, clock_skew_clamped
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
         $7::varchar, $8::varchar, $9::varchar, $10::boolean, $11::boolean,
         $12::text,
         CASE WHEN $13::boolean THEN ST_SetSRID(ST_MakePoint($14::double precision, $15::double precision), 4326)::geography ELSE NULL END,
         $16::timestamptz, $17::timestamptz,
         $18::varchar, $19::text, $20::boolean, $21::boolean
       )
       RETURNING id, server_ts`,
      [
        actor.school_id,
        input.trip_id,
        trip.bus_id,
        input.student_id,
        input.stop_id ?? null,
        actor.sub,
        input.idempotency_key,
        input.event_type,
        input.verification_method,
        input.verified,
        input.override_flag,
        input.override_reason ?? null,
        hasCoords,
        input.location?.lng ?? 0,
        input.location?.lat ?? 0,
        resolution.effectiveDeviceTs,
        serverNowIso,
        input.exception_code ?? null,
        input.exception_notes ?? null,
        resolution.supersededByNewerEvent,
        resolution.clockSkewClamped,
      ],
    );

    const inserted = insertRes.rows[0];
    if (!inserted) {
      throw new NotFoundError('BoardingEvent', input.idempotency_key);
    }

    if (resolution.appliedToCurrentState) {
      await client.query(
        `UPDATE trip_student_assignments
         SET
           status = $4::varchar,
           last_event_device_ts = $5::timestamptz,
           last_boarding_event_id = $6::uuid
         WHERE school_id = $1::uuid AND trip_id = $2::uuid AND student_id = $3::uuid`,
        [
          actor.school_id,
          input.trip_id,
          input.student_id,
          resolution.effectiveStudentStatus,
          resolution.effectiveDeviceTs,
          inserted.id,
        ],
      );
    }

    const auditAction = resolution.supersededByNewerEvent
      ? 'BOARDING_OFFLINE_OUT_OF_ORDER_RECONCILED'
      : input.event_type === 'EXCEPTION'
        ? 'BOARDING_EXCEPTION_RECORDED'
        : input.override_flag
          ? 'BOARDING_OVERRIDE_RECORDED'
          : 'BOARDING_EVENT_RECORDED';

    await appendAuditLog(client, {
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'ATTENDANT',
      action: auditAction,
      resourceType: 'boarding_event',
      resourceId: inserted.id,
      metadata: {
        tripId: input.trip_id,
        studentId: input.student_id,
        eventType: input.event_type,
        effectiveStatus: resolution.effectiveStudentStatus,
        appliedToCurrentState: resolution.appliedToCurrentState,
        supersededByNewerEvent: resolution.supersededByNewerEvent,
        clockSkewClamped: resolution.clockSkewClamped,
        deviceTs: resolution.effectiveDeviceTs,
        serverTs: inserted.server_ts.toISOString(),
        ...(input.exception_code ? { exceptionCode: input.exception_code } : {}),
      },
    });

    return BoardingConfirmationReceiptSchema.parse({
      boarding_event_id: inserted.id,
      idempotency_key: input.idempotency_key,
      trip_id: input.trip_id,
      student_id: input.student_id,
      event_type: input.event_type,
      effective_student_status: resolution.effectiveStudentStatus,
      applied_to_current_state: resolution.appliedToCurrentState,
      superseded_by_newer_event: resolution.supersededByNewerEvent,
      clock_skew_clamped: resolution.clockSkewClamped,
      device_ts: resolution.effectiveDeviceTs,
      server_ts: inserted.server_ts.toISOString(),
      deduplicated: false,
    });
  }

  public async confirmOfflineBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    input: OfflineBoardingConfirmation,
  ): Promise<BoardingConfirmationReceipt> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'ATTENDANT', userId: actor.sub },
      async (client) => this.confirmSingleOfflineEventInTx(client, actor, input),
    );
  }

  public async syncOfflineBoardingBatch(
    actor: AccessTokenClaims & { school_id: string },
    events: readonly OfflineBoardingConfirmation[],
  ): Promise<OfflineBoardingBatchResponse> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'ATTENDANT', userId: actor.sub },
      async (client) => {
        const results: BoardingConfirmationReceipt[] = [];
        let deduplicatedCount = 0;
        let supersededCount = 0;

        for (const ev of events) {
          const receipt = await this.confirmSingleOfflineEventInTx(client, actor, ev);
          results.push(receipt);
          if (receipt.deduplicated) deduplicatedCount += 1;
          if (!receipt.deduplicated && receipt.superseded_by_newer_event) supersededCount += 1;
        }

        const serverTs = new Date().toISOString();
        return OfflineBoardingBatchResponseSchema.parse({
          synced_count: results.length - deduplicatedCount,
          deduplicated_count: deduplicatedCount,
          superseded_count: supersededCount,
          server_ts: serverTs,
          results,
        });
      },
    );
  }

  public async resolveConsentedParentStudentsForTrip(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly tripId: string;
  }): Promise<readonly ParentStudentLiveScope[]> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'PARENT', userId: params.guardianUserId },
      async (client) => {
        const res = await client.query<{
          student_id: string;
          display_name: string;
          status: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION' | 'CANCELLED';
          stop_name: string | null;
        }>(
          `SELECT
             s.id AS student_id,
             s.display_name,
             tsa.status,
             rs.name AS stop_name
           FROM guardian_student_links gsl
           JOIN students s
             ON s.school_id = gsl.school_id AND s.id = gsl.student_id
           JOIN trip_student_assignments tsa
             ON tsa.school_id = gsl.school_id AND tsa.student_id = gsl.student_id
           LEFT JOIN route_stops rs
             ON rs.school_id = tsa.school_id AND rs.id = COALESCE(tsa.pickup_stop_id, tsa.dropoff_stop_id)
           WHERE gsl.school_id = $1::uuid
             AND gsl.guardian_user_id = $2::uuid
             AND gsl.consent_status = 'GRANTED'
             AND tsa.trip_id = $3::uuid
             AND tsa.status <> 'CANCELLED'
             AND s.is_active = true`,
          [params.schoolId, params.guardianUserId, params.tripId],
        );

        return res.rows.map((r) => ({
          studentId: r.student_id,
          studentDisplayName: r.display_name,
          boardingStatus: r.status === 'CANCELLED' ? 'ASSIGNED' : r.status,
          assignedStopName: r.stop_name,
        }));
      },
    );
  }

  public async isAttendantAssignedToTrip(params: {
    readonly schoolId: string;
    readonly attendantUserId: string;
    readonly tripId: string;
  }): Promise<boolean> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'ATTENDANT', userId: params.attendantUserId },
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
           FROM trips
           WHERE school_id = $1::uuid
             AND id = $2::uuid
             AND attendant_user_id = $3::uuid
             AND status IN ('SCHEDULED', 'IN_PROGRESS')`,
          [params.schoolId, params.tripId, params.attendantUserId],
        );
        return (res.rowCount ?? 0) > 0;
      },
    );
  }

  public async getSchoolAdminFleet(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminFleetResponse> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'SCHOOL_ADMIN', userId: actor.sub },
      async (client) => {
        const busesRes = await client.query<{
          id: string;
          registration_number: string;
          fleet_code: string;
          capacity: number;
          status: 'ACTIVE' | 'MAINTENANCE' | 'RETIRED';
        }>(
          `SELECT id, registration_number, fleet_code, capacity, status
           FROM buses
           WHERE school_id = $1
           ORDER BY fleet_code ASC`,
          [actor.school_id],
        );

        const routesRes = await client.query<{
          id: string;
          name: string;
          code: string;
          direction: 'MORNING' | 'AFTERNOON' | 'SPECIAL';
          is_active: boolean;
          stop_count: number;
        }>(
          `SELECT
             r.id,
             r.name,
             r.code,
             r.direction,
             r.is_active,
             COUNT(rs.id)::int AS stop_count
           FROM routes r
           LEFT JOIN route_stops rs ON rs.school_id = r.school_id AND rs.route_id = r.id
           WHERE r.school_id = $1
           GROUP BY r.id, r.name, r.code, r.direction, r.is_active
           ORDER BY r.code ASC`,
          [actor.school_id],
        );

        return projectSchoolAdminFleetDto({
          schoolId: actor.school_id,
          buses: busesRes.rows.map((b) => ({
            busId: b.id,
            registrationNumber: b.registration_number,
            fleetCode: b.fleet_code,
            capacity: b.capacity,
            status: b.status,
          })),
          routes: routesRes.rows.map((r) => ({
            routeId: r.id,
            name: r.name,
            code: r.code,
            direction: r.direction,
            isActive: r.is_active,
            stopCount: r.stop_count,
          })),
        });
      },
    );
  }

  public async getSchoolAdminRoster(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminRosterResponse> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'SCHOOL_ADMIN', userId: actor.sub },
      async (client) => {
        const studentsRes = await client.query<{
          id: string;
          student_code: string;
          display_name: string;
          grade_level: string | null;
          is_active: boolean;
          consented_count: number;
        }>(
          `SELECT
             s.id,
             s.student_code,
             s.display_name,
             s.grade_level,
             s.is_active,
             COUNT(gsl.id) FILTER (WHERE gsl.consent_status = 'GRANTED')::int AS consented_count
           FROM students s
           LEFT JOIN guardian_student_links gsl
             ON gsl.school_id = s.school_id AND gsl.student_id = s.id
           WHERE s.school_id = $1 AND s.anonymized_at IS NULL
           GROUP BY s.id, s.student_code, s.display_name, s.grade_level, s.is_active
           ORDER BY s.student_code ASC`,
          [actor.school_id],
        );

        await appendAuditLog(client, {
          schoolId: actor.school_id,
          actorUserId: actor.sub,
          actorRole: 'SCHOOL_ADMIN',
          action: 'ADMIN_ROSTER_VIEWED',
          resourceType: 'students',
          resourceId: actor.school_id,
          metadata: { studentCount: studentsRes.rows.length },
        });

        return projectSchoolAdminRosterDto({
          schoolId: actor.school_id,
          students: studentsRes.rows.map((s) => ({
            studentId: s.id,
            studentCode: s.student_code,
            displayName: s.display_name,
            gradeLevel: s.grade_level,
            isActive: s.is_active,
            consentedGuardiansCount: s.consented_count,
          })),
        });
      },
    );
  }

  public async getSchoolAdminAuditLogs(
    actor: AccessTokenClaims & { school_id: string },
    limit = 50,
  ): Promise<SchoolAdminAuditLogsResponse> {
    const safeLimit = Math.min(200, Math.max(1, limit));

    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'SCHOOL_ADMIN', userId: actor.sub },
      async (client) => {
        await appendAuditLog(client, {
          schoolId: actor.school_id,
          actorUserId: actor.sub,
          actorRole: 'SCHOOL_ADMIN',
          action: 'ADMIN_AUDIT_LOGS_VIEWED',
          resourceType: 'audit_logs',
          resourceId: actor.school_id,
          metadata: { limit: safeLimit },
        });

        const logsRes = await client.query<{
          id: string;
          actor_user_id: string | null;
          actor_role: DbUserRole;
          action: string;
          resource_type: string;
          resource_id: string;
          metadata: Record<string, unknown>;
          created_at: Date;
        }>(
          `SELECT
             id, actor_user_id, actor_role, action, resource_type, resource_id, metadata, created_at
           FROM audit_logs
           WHERE school_id = $1
           ORDER BY created_at DESC
           LIMIT $2`,
          [actor.school_id, safeLimit],
        );

        return projectSchoolAdminAuditLogsDto({
          schoolId: actor.school_id,
          auditLogs: logsRes.rows.map((l) => ({
            id: l.id,
            actorUserId: l.actor_user_id,
            actorRole: l.actor_role,
            action: l.action,
            resourceType: l.resource_type,
            resourceId: l.resource_id,
            metadata: l.metadata ?? {},
            createdAt: l.created_at,
          })),
        });
      },
    );
  }

  public async updateGuardianConsent(
    actor: AccessTokenClaims & { school_id: string },
    params: { guardianUserId: string; studentId: string; consentStatus: ConsentStatus },
  ): Promise<{ consentStatus: ConsentStatus; updatedAt: string }> {
    return withTenantContext(
      this.pool,
      { schoolId: actor.school_id, role: 'SCHOOL_ADMIN', userId: actor.sub },
      async (client) => {
        const res = await client.query<{ consent_updated_at: Date }>(
          `INSERT INTO guardian_student_links (
             school_id,
             guardian_user_id,
             student_id,
             consent_status,
             consent_updated_at,
             consent_granted_at,
             consent_revoked_at
           )
           VALUES (
             $1,
             $2,
             $3,
             $4::text::consent_status,
             now(),
             CASE WHEN $4::text = 'GRANTED' THEN now() ELSE NULL END,
             CASE WHEN $4::text = 'REVOKED' THEN now() ELSE NULL END
           )
           ON CONFLICT (school_id, guardian_user_id, student_id)
           DO UPDATE SET
             consent_status = EXCLUDED.consent_status,
             consent_updated_at = now(),
             consent_granted_at = CASE
               WHEN EXCLUDED.consent_status = 'GRANTED' THEN now()
               ELSE guardian_student_links.consent_granted_at
             END,
             consent_revoked_at = CASE
               WHEN EXCLUDED.consent_status = 'REVOKED' THEN now()
               ELSE guardian_student_links.consent_revoked_at
             END
           RETURNING consent_updated_at`,
          [actor.school_id, params.guardianUserId, params.studentId, params.consentStatus],
        );

        const row = res.rows[0];
        if (!row) {
          throw new NotFoundError('GuardianStudentLink');
        }

        await appendAuditLog(client, {
          schoolId: actor.school_id,
          actorUserId: actor.sub,
          actorRole: 'SCHOOL_ADMIN',
          action: 'GUARDIAN_CONSENT_UPDATED',
          resourceType: 'guardian_student_link',
          resourceId: `${params.guardianUserId}:${params.studentId}`,
          metadata: { consentStatus: params.consentStatus },
        });

        return {
          consentStatus: params.consentStatus,
          updatedAt: row.consent_updated_at.toISOString(),
        };
      },
    );
  }

  public async getPlatformHealthMetrics(
    actor: AccessTokenClaims,
  ): Promise<PlatformHealthMetricsResponse> {
    return withPlatformAdminContext(this.pool, { userId: actor.sub }, async (client) => {
      const countsRes = await client.query<{
        active_schools: number;
        active_buses: number;
        trips_in_progress: number;
        telemetry_24h: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM schools WHERE status = 'ACTIVE') AS active_schools,
           (SELECT COUNT(*)::int FROM buses WHERE status = 'ACTIVE') AS active_buses,
           (SELECT COUNT(*)::int FROM trips WHERE status = 'IN_PROGRESS') AS trips_in_progress,
           (SELECT COUNT(*)::int FROM telemetry_points WHERE device_ts >= now() - INTERVAL '24 hours') AS telemetry_24h`,
      );

      const metricsRes = await client.query<{
        overspeed_7d: number;
        panic_7d: number;
        avg_speed_7d: string;
      }>(
        `SELECT
           COALESCE(SUM(overspeed_point_count), 0)::int AS overspeed_7d,
           COALESCE(SUM(panic_event_count), 0)::int AS panic_7d,
           COALESCE(AVG(avg_speed_kmh), 0)::text AS avg_speed_7d
         FROM telemetry_route_metrics_daily
         WHERE metric_date >= CURRENT_DATE - 7`,
      );

      await appendAuditLog(client, {
        schoolId: null,
        actorUserId: actor.sub,
        actorRole: 'PLATFORM_ADMIN',
        action: 'PLATFORM_METRICS_VIEWED',
        resourceType: 'platform_metrics',
        resourceId: 'global',
      });

      const counts = countsRes.rows[0];
      const metrics = metricsRes.rows[0];

      return projectPlatformHealthMetricsDto({
        activeSchoolsCount: counts?.active_schools ?? 0,
        activeBusesCount: counts?.active_buses ?? 0,
        tripsInProgressCount: counts?.trips_in_progress ?? 0,
        telemetryPointsLast24h: counts?.telemetry_24h ?? 0,
        overspeedEventsLast7d: metrics?.overspeed_7d ?? 0,
        panicEventsLast7d: metrics?.panic_7d ?? 0,
        avgFleetSpeedKmhLast7d: Number(metrics?.avg_speed_7d ?? 0),
      });
    });
  }
}
