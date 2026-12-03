import type {
  AuthPrincipalScopes,
  RawAttendantRosterSource,
  RawDriverHudSource,
  RawParentTripRecord,
  RefreshTokenRecord,
} from '@repo/auth';
import type { LiveTripAccessResolver } from '@repo/notifications';
import type {
  AccessTokenClaims,
  BoardingConfirmationReceipt,
  ConsentStatus,
  DbUserRole,
  OfflineBoardingBatchResponse,
  OfflineBoardingConfirmation,
  PlatformHealthMetricsResponse,
  RecordBoardingRequest,
  RecordBoardingResponse,
  SchoolAdminAuditLogsResponse,
  SchoolAdminFleetResponse,
  SchoolAdminRosterResponse,
} from '@repo/types';

export interface PasswordLoginInput {
  readonly email: string;
  readonly password: string;
  readonly schoolSlug?: string;
}

export interface GatewayRepository extends LiveTripAccessResolver {
  authenticateWithPassword(input: PasswordLoginInput): Promise<AuthPrincipalScopes>;
  resolvePrincipalScopes(
    userId: string,
    schoolId: string | null,
  ): Promise<AuthPrincipalScopes | null>;
  recordSecurityAudit(entry: {
    schoolId: string | null;
    actorUserId: string | null;
    actorRole: DbUserRole;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  handleRefreshReuseDetected(record: RefreshTokenRecord): Promise<void>;

  // Role-scoped data readers & mutators
  getParentActiveTrips(actor: AccessTokenClaims & { school_id: string }): Promise<{
    rows: RawParentTripRecord[];
    liveConsentedStudentIds: Set<string>;
  }>;
  getDriverHud(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<RawDriverHudSource | null>;
  getAttendantTripRoster(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
  ): Promise<RawAttendantRosterSource>;
  recordBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    tripId: string,
    input: RecordBoardingRequest,
  ): Promise<RecordBoardingResponse>;

  // Step 6 offline-first attendant boarding confirmation & batch queue sync
  confirmOfflineBoardingEvent(
    actor: AccessTokenClaims & { school_id: string },
    input: OfflineBoardingConfirmation,
  ): Promise<BoardingConfirmationReceipt>;
  syncOfflineBoardingBatch(
    actor: AccessTokenClaims & { school_id: string },
    events: readonly OfflineBoardingConfirmation[],
  ): Promise<OfflineBoardingBatchResponse>;

  getSchoolAdminFleet(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminFleetResponse>;
  getSchoolAdminRoster(
    actor: AccessTokenClaims & { school_id: string },
  ): Promise<SchoolAdminRosterResponse>;
  getSchoolAdminAuditLogs(
    actor: AccessTokenClaims & { school_id: string },
    limit?: number,
  ): Promise<SchoolAdminAuditLogsResponse>;
  updateGuardianConsent(
    actor: AccessTokenClaims & { school_id: string },
    params: { guardianUserId: string; studentId: string; consentStatus: ConsentStatus },
  ): Promise<{ consentStatus: ConsentStatus; updatedAt: string }>;

  getPlatformHealthMetrics(actor: AccessTokenClaims): Promise<PlatformHealthMetricsResponse>;
}
