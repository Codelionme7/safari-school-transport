import { randomUUID } from 'node:crypto';
import {
  type AuthPrincipalScopes,
  type RawAttendantRosterSource,
  type RawDriverHudSource,
  type RawParentTripRecord,
  type RefreshTokenRecord,
  projectPlatformHealthMetricsDto,
  projectSchoolAdminAuditLogsDto,
  projectSchoolAdminFleetDto,
  projectSchoolAdminRosterDto,
  verifyPassword,
} from '@repo/auth';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@repo/errors';
import { type ParentStudentLiveScope, resolveOfflineBoardingState } from '@repo/notifications';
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
import type {
  GatewayRepository,
  PasswordLoginInput,
} from '../../src/repositories/gateway-repository.js';

export interface SeededUser {
  readonly id: string;
  readonly schoolId: string | null;
  readonly schoolSlug?: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: DbUserRole;
  readonly isActive: boolean;
  readonly assignedRouteIds?: string[];
  readonly assignedBusIds?: string[];
}

export type AuditEntryRecord = {
  readonly id: string;
  readonly schoolId: string | null;
  readonly actorUserId: string | null;
  readonly actorRole: DbUserRole;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
};

export class InMemoryGatewayRepository implements GatewayRepository {
  public readonly auditLogs: AuditEntryRecord[] = [];
  private readonly users = new Map<string, SeededUser>();
  private readonly guardianConsents = new Map<string, ConsentStatus>();
  private readonly parentTripsByGuardian = new Map<string, RawParentTripRecord[]>();
  private readonly driverHuds = new Map<string, RawDriverHudSource>();
  private readonly attendantRosters = new Map<
    string,
    { attendantUserId: string; schoolId: string; source: RawAttendantRosterSource }
  >();
  private readonly boardingByIdempotency = new Map<string, RecordBoardingResponse>();
  private readonly offlineReceiptsByIdempotency = new Map<string, BoardingConfirmationReceipt>();
  private readonly studentStateByTrip = new Map<
    string,
    {
      status: EffectiveStudentBoardingStatus;
      lastDeviceTs: string | null;
      lastIdempotencyKey: string | null;
    }
  >();

  constructor(private readonly pepper: string) {}

  public seedUser(user: SeededUser): void {
    this.users.set(user.id, user);
  }

  public setGuardianConsent(
    schoolId: string,
    guardianUserId: string,
    studentId: string,
    status: ConsentStatus,
  ): void {
    this.guardianConsents.set(`${schoolId}:${guardianUserId}:${studentId}`, status);
  }

  public seedParentTrips(guardianUserId: string, rows: RawParentTripRecord[]): void {
    this.parentTripsByGuardian.set(guardianUserId, rows);
  }

  public seedDriverHud(driverUserId: string, hud: RawDriverHudSource): void {
    this.driverHuds.set(driverUserId, hud);
  }

  public seedAttendantRoster(params: {
    tripId: string;
    schoolId: string;
    attendantUserId: string;
    source: RawAttendantRosterSource;
  }): void {
    this.attendantRosters.set(params.tripId, {
      attendantUserId: params.attendantUserId,
      schoolId: params.schoolId,
      source: params.source,
    });
  }

  private getConsentedStudentsForGuardian(schoolId: string, guardianUserId: string): string[] {
    const prefix = `${schoolId}:${guardianUserId}:`;
    const ids: string[] = [];
    for (const [key, status] of this.guardianConsents.entries()) {
      if (key.startsWith(prefix) && status === 'GRANTED') {
        ids.push(key.slice(prefix.length));
      }
    }
    return ids;
  }

  public async authenticateWithPassword(input: PasswordLoginInput): Promise<AuthPrincipalScopes> {
    const matched = Array.from(this.users.values()).find((u) => {
      if (u.email.toLowerCase() !== input.email.toLowerCase()) return false;
      if (input.schoolSlug) {
        return u.schoolSlug === input.schoolSlug;
      }
      return u.role === 'PLATFORM_ADMIN' && u.schoolId === null;
    });

    if (!matched) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const ok = await verifyPassword(input.password, matched.passwordHash, this.pepper);
    if (!ok || !matched.isActive) {
      await this.recordSecurityAudit({
        schoolId: matched.schoolId,
        actorUserId: matched.id,
        actorRole: matched.role,
        action: 'AUTH_LOGIN_FAILED',
        resourceType: 'user',
        resourceId: matched.id,
      });
      throw new UnauthorizedError('Invalid email or password');
    }

    await this.recordSecurityAudit({
      schoolId: matched.schoolId,
      actorUserId: matched.id,
      actorRole: matched.role,
      action: 'AUTH_TOKEN_ISSUED',
      resourceType: 'user',
      resourceId: matched.id,
    });

    const scopes = await this.resolvePrincipalScopes(matched.id, matched.schoolId);
    if (!scopes) {
      throw new UnauthorizedError('Account inactive');
    }
    return scopes;
  }

  public async resolvePrincipalScopes(
    userId: string,
    schoolId: string | null,
  ): Promise<AuthPrincipalScopes | null> {
    const user = this.users.get(userId);
    if (!user || !user.isActive || user.schoolId !== schoolId) {
      return null;
    }

    const consentedStudentIds =
      user.role === 'PARENT' && user.schoolId
        ? this.getConsentedStudentsForGuardian(user.schoolId, user.id)
        : [];

    return {
      userId: user.id,
      role: user.role,
      schoolId: user.schoolId,
      assignedRouteIds: user.assignedRouteIds ?? [],
      assignedBusIds: user.assignedBusIds ?? [],
      consentedStudentIds,
    };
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
    this.auditLogs.push({
      id: randomUUID(),
      schoolId: entry.schoolId,
      actorUserId: entry.actorUserId,
      actorRole: entry.actorRole,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      metadata: entry.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
  }

  public async handleRefreshReuseDetected(record: RefreshTokenRecord): Promise<void> {
    await this.recordSecurityAudit({
      schoolId: record.schoolId,
      actorUserId: record.userId,
      actorRole: record.role,
      action: 'REFRESH_TOKEN_REUSE_DETECTED',
      resourceType: 'refresh_token_family',
      resourceId: record.familyId,
    });
  }

  public async getParentActiveTrips(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<{ rows: RawParentTripRecord[]; liveConsentedStudentIds: Set<string> }> {
    const liveIds = new Set(this.getConsentedStudentsForGuardian(actor.school_id, actor.sub));
    const seeded = this.parentTripsByGuardian.get(actor.sub) ?? [];
    const rows = seeded.map((r) => ({
      ...r,
      consentStatus:
        this.guardianConsents.get(`${actor.school_id}:${actor.sub}:${r.studentId}`) ?? 'REVOKED',
    }));

    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'PARENT',
      action: 'PARENT_ACTIVE_TRIPS_VIEWED',
      resourceType: 'guardian_trips',
      resourceId: actor.sub,
    });

    return { rows, liveConsentedStudentIds: liveIds };
  }

  public async getDriverHud(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<RawDriverHudSource | null> {
    return this.driverHuds.get(actor.sub) ?? null;
  }

  public async getAttendantTripRoster(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
  ): Promise<RawAttendantRosterSource> {
    const item = this.attendantRosters.get(tripId);
    if (!item || item.schoolId !== actor.school_id || item.attendantUserId !== actor.sub) {
      throw new ForbiddenError(
        'Attendant is only permitted to access rosters for their own active or scheduled trips',
      );
    }

    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'ATTENDANT',
      action: 'ATTENDANT_ROSTER_VIEWED',
      resourceType: 'trip',
      resourceId: tripId,
    });

    return item.source;
  }

  public async recordBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
    input: RecordBoardingRequest,
  ): Promise<RecordBoardingResponse> {
    const item = this.attendantRosters.get(tripId);
    if (!item || item.schoolId !== actor.school_id || item.attendantUserId !== actor.sub) {
      throw new ForbiddenError('Attendant is not assigned to this active or scheduled trip');
    }

    const studentInTrip = item.source.students.some((s) => s.studentId === input.studentId);
    if (!studentInTrip) {
      throw new NotFoundError('TripStudentAssignment', input.studentId);
    }

    const dedupKey = `${actor.school_id}:${input.idempotencyKey}`;
    const existing = this.boardingByIdempotency.get(dedupKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }

    const response = RecordBoardingResponseSchema.parse({
      boardingEventId: randomUUID(),
      tripId,
      studentId: input.studentId,
      action: input.action,
      verified: input.verified,
      overrideFlag: input.overrideFlag,
      serverTs: new Date().toISOString(),
      deduplicated: false,
    });

    this.boardingByIdempotency.set(dedupKey, response);
    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'ATTENDANT',
      action: input.overrideFlag ? 'BOARDING_OVERRIDE_RECORDED' : 'BOARDING_EVENT_RECORDED',
      resourceType: 'boarding_event',
      resourceId: response.boardingEventId,
    });

    return response;
  }

  public async confirmOfflineBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    input: OfflineBoardingConfirmation,
  ): Promise<BoardingConfirmationReceipt> {
    const item = this.attendantRosters.get(input.trip_id);
    if (!item || item.schoolId !== actor.school_id || item.attendantUserId !== actor.sub) {
      throw new ForbiddenError('Attendant is not assigned to this active or scheduled trip');
    }

    const studentEntry = item.source.students.find((s) => s.studentId === input.student_id);
    if (!studentEntry) {
      throw new NotFoundError('TripStudentAssignment', input.student_id);
    }

    const studentStateKey = `${actor.school_id}:${input.trip_id}:${input.student_id}`;
    const currentState = this.studentStateByTrip.get(studentStateKey) ?? {
      status: studentEntry.assignmentStatus,
      lastDeviceTs: null,
      lastIdempotencyKey: null,
    };

    const dedupKey = `${actor.school_id}:${input.idempotency_key}`;
    const existing = this.offlineReceiptsByIdempotency.get(dedupKey);
    if (existing) {
      await this.recordSecurityAudit({
        schoolId: actor.school_id,
        actorUserId: actor.sub,
        actorRole: 'ATTENDANT',
        action: 'BOARDING_SYNC_DUPLICATE_REPLAY',
        resourceType: 'boarding_event',
        resourceId: existing.boarding_event_id,
        metadata: {
          tripId: input.trip_id,
          studentId: input.student_id,
          idempotencyKey: input.idempotency_key,
        },
      });
      return BoardingConfirmationReceiptSchema.parse({
        ...existing,
        effective_student_status: currentState.status,
        deduplicated: true,
      });
    }

    const serverTs = new Date().toISOString();
    const resolution = resolveOfflineBoardingState({
      incomingIdempotencyKey: input.idempotency_key,
      incomingAction: input.event_type,
      incomingDeviceTs: input.device_ts,
      serverTs,
      currentStatus: currentState.status,
      currentLastDeviceTs: currentState.lastDeviceTs,
      currentLastIdempotencyKey: currentState.lastIdempotencyKey,
    });

    if (resolution.appliedToCurrentState) {
      this.studentStateByTrip.set(studentStateKey, {
        status: resolution.effectiveStudentStatus,
        lastDeviceTs: resolution.effectiveDeviceTs,
        lastIdempotencyKey: input.idempotency_key,
      });

      // Keep in-memory roster and parent trip views synchronized
      const updatedStudents = item.source.students.map((s) =>
        s.studentId === input.student_id
          ? { ...s, assignmentStatus: resolution.effectiveStudentStatus }
          : s,
      );
      this.attendantRosters.set(input.trip_id, {
        ...item,
        source: { ...item.source, students: updatedStudents },
      });

      for (const [guardianId, pRows] of this.parentTripsByGuardian.entries()) {
        this.parentTripsByGuardian.set(
          guardianId,
          pRows.map((pr) =>
            pr.tripId === input.trip_id &&
            pr.studentId === input.student_id &&
            resolution.effectiveStudentStatus !== 'CANCELLED'
              ? { ...pr, boardingStatus: resolution.effectiveStudentStatus }
              : pr,
          ),
        );
      }
    }

    const receipt = BoardingConfirmationReceiptSchema.parse({
      boarding_event_id: randomUUID(),
      idempotency_key: input.idempotency_key,
      trip_id: input.trip_id,
      student_id: input.student_id,
      event_type: input.event_type,
      effective_student_status: resolution.effectiveStudentStatus,
      applied_to_current_state: resolution.appliedToCurrentState,
      superseded_by_newer_event: resolution.supersededByNewerEvent,
      clock_skew_clamped: resolution.clockSkewClamped,
      device_ts: resolution.effectiveDeviceTs,
      server_ts: serverTs,
      deduplicated: false,
    });

    this.offlineReceiptsByIdempotency.set(dedupKey, receipt);

    const auditAction = resolution.supersededByNewerEvent
      ? 'BOARDING_OFFLINE_OUT_OF_ORDER_RECONCILED'
      : input.event_type === 'EXCEPTION'
        ? 'BOARDING_EXCEPTION_RECORDED'
        : input.override_flag
          ? 'BOARDING_OVERRIDE_RECORDED'
          : 'BOARDING_EVENT_RECORDED';

    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'ATTENDANT',
      action: auditAction,
      resourceType: 'boarding_event',
      resourceId: receipt.boarding_event_id,
      metadata: {
        tripId: input.trip_id,
        studentId: input.student_id,
        eventType: input.event_type,
        appliedToCurrentState: resolution.appliedToCurrentState,
        supersededByNewerEvent: resolution.supersededByNewerEvent,
      },
    });

    return receipt;
  }

  public async syncOfflineBoardingBatch(
    actor: AccessTokenClaims & { school_id: string },
    events: readonly OfflineBoardingConfirmation[],
  ): Promise<OfflineBoardingBatchResponse> {
    const results: BoardingConfirmationReceipt[] = [];
    let deduplicatedCount = 0;
    let supersededCount = 0;

    for (const ev of events) {
      const r = await this.confirmOfflineBoardingEvent(actor, ev);
      results.push(r);
      if (r.deduplicated) deduplicatedCount += 1;
      if (!r.deduplicated && r.superseded_by_newer_event) supersededCount += 1;
    }

    return OfflineBoardingBatchResponseSchema.parse({
      synced_count: results.length - deduplicatedCount,
      deduplicated_count: deduplicatedCount,
      superseded_count: supersededCount,
      server_ts: new Date().toISOString(),
      results,
    });
  }

  public async resolveConsentedParentStudentsForTrip(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly tripId: string;
  }): Promise<readonly ParentStudentLiveScope[]> {
    const consentedIds = new Set(
      this.getConsentedStudentsForGuardian(params.schoolId, params.guardianUserId),
    );
    const parentRows = this.parentTripsByGuardian.get(params.guardianUserId) ?? [];
    return parentRows
      .filter((r) => r.tripId === params.tripId && consentedIds.has(r.studentId))
      .map((r) => ({
        studentId: r.studentId,
        studentDisplayName: r.studentDisplayName,
        boardingStatus: r.boardingStatus,
        assignedStopName: r.stopName,
      }));
  }

  public async isAttendantAssignedToTrip(params: {
    readonly schoolId: string;
    readonly attendantUserId: string;
    readonly tripId: string;
  }): Promise<boolean> {
    const roster = this.attendantRosters.get(params.tripId);
    return Boolean(
      roster &&
      roster.schoolId === params.schoolId &&
      roster.attendantUserId === params.attendantUserId,
    );
  }

  public async getSchoolAdminFleet(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminFleetResponse> {
    return projectSchoolAdminFleetDto({
      schoolId: actor.school_id,
      buses: [
        {
          busId: '77777777-7777-4777-8777-777777777777',
          registrationNumber: 'KAA-100A',
          fleetCode: 'BUS-1',
          capacity: 40,
          status: 'ACTIVE',
          deviceSecret: 'hidden-device-secret',
        },
      ],
      routes: [
        {
          routeId: '66666666-6666-4666-8666-666666666666',
          name: 'Morning North',
          code: 'R-NORTH',
          direction: 'MORNING',
          isActive: true,
          stopCount: 4,
        },
      ],
    });
  }

  public async getSchoolAdminRoster(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminRosterResponse> {
    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'SCHOOL_ADMIN',
      action: 'ADMIN_ROSTER_VIEWED',
      resourceType: 'students',
      resourceId: actor.school_id,
    });

    return projectSchoolAdminRosterDto({
      schoolId: actor.school_id,
      students: [
        {
          studentId: '33333333-3333-4333-8333-333333333333',
          studentCode: 'STU-001',
          displayName: 'Consented Child A',
          gradeLevel: 'Grade 4',
          isActive: true,
          consentedGuardiansCount: 1,
          rfidTagHash: 'secret_rfid_hash_never_leak',
        },
      ],
    });
  }

  public async getSchoolAdminAuditLogs(
    actor: AccessTokenClaims & { school_id: string },
    limit = 50,
  ): Promise<SchoolAdminAuditLogsResponse> {
    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'SCHOOL_ADMIN',
      action: 'ADMIN_AUDIT_LOGS_VIEWED',
      resourceType: 'audit_logs',
      resourceId: actor.school_id,
    });

    const filtered = this.auditLogs
      .filter((l) => l.schoolId === actor.school_id)
      .slice(-limit)
      .reverse();

    return projectSchoolAdminAuditLogsDto({
      schoolId: actor.school_id,
      auditLogs: filtered,
    });
  }

  public async updateGuardianConsent(
    actor: AccessTokenClaims & { school_id: string },
    params: { guardianUserId: string; studentId: string; consentStatus: ConsentStatus },
  ): Promise<{ consentStatus: ConsentStatus; updatedAt: string }> {
    this.setGuardianConsent(
      actor.school_id,
      params.guardianUserId,
      params.studentId,
      params.consentStatus,
    );
    const updatedAt = new Date().toISOString();

    await this.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: 'SCHOOL_ADMIN',
      action: 'GUARDIAN_CONSENT_UPDATED',
      resourceType: 'guardian_student_link',
      resourceId: `${params.guardianUserId}:${params.studentId}`,
    });

    return { consentStatus: params.consentStatus, updatedAt };
  }

  public async getPlatformHealthMetrics(
    actor: AccessTokenClaims,
  ): Promise<PlatformHealthMetricsResponse> {
    await this.recordSecurityAudit({
      schoolId: null,
      actorUserId: actor.sub,
      actorRole: 'PLATFORM_ADMIN',
      action: 'PLATFORM_METRICS_VIEWED',
      resourceType: 'platform_metrics',
      resourceId: 'global',
    });

    return projectPlatformHealthMetricsDto({
      activeSchoolsCount: 2,
      activeBusesCount: 8,
      tripsInProgressCount: 3,
      telemetryPointsLast24h: 4200,
      overspeedEventsLast7d: 1,
      panicEventsLast7d: 0,
      avgFleetSpeedKmhLast7d: 37.5,
    });
  }
}
