import {
  type AttendantTripRosterView,
  AttendantTripRosterViewSchema,
  type ConsentStatus,
  type DbUserRole,
  type DriverHudView,
  DriverHudViewSchema,
  type ParentActiveTripsResponse,
  ParentActiveTripsResponseSchema,
  type PlatformHealthMetricsResponse,
  PlatformHealthMetricsResponseSchema,
  type SchoolAdminAuditLogsResponse,
  SchoolAdminAuditLogsResponseSchema,
  type SchoolAdminFleetResponse,
  SchoolAdminFleetResponseSchema,
  type SchoolAdminRosterResponse,
  SchoolAdminRosterResponseSchema,
} from '@repo/types';

export interface RelativeEtaInput {
  readonly distanceMeters: number | null;
  readonly currentSpeedKmh: number | null;
  readonly fallbackScheduledOffsetMinutes: number | null;
}

/**
 * Computes a privacy-safe integer relative ETA in minutes without exposing raw GPS coordinates.
 */
export function computeRelativeEtaMinutes(input: RelativeEtaInput): number | null {
  if (input.distanceMeters !== null && Number.isFinite(input.distanceMeters)) {
    if (input.distanceMeters <= 40) {
      return 0;
    }
    // Clamp effective urban school-bus speed to [20, 90] km/h so temporary stops still yield stable ETAs.
    const rawSpeed = input.currentSpeedKmh ?? 30;
    const effectiveSpeedKmh = Math.min(90, Math.max(20, rawSpeed));
    const minutes = Math.ceil((input.distanceMeters / 1000 / effectiveSpeedKmh) * 60);
    return Math.min(240, Math.max(1, minutes));
  }

  if (
    input.fallbackScheduledOffsetMinutes !== null &&
    Number.isFinite(input.fallbackScheduledOffsetMinutes)
  ) {
    return Math.min(240, Math.max(0, Math.round(input.fallbackScheduledOffsetMinutes)));
  }

  return null;
}

export interface RawParentTripRecord {
  readonly studentId: string;
  readonly studentDisplayName: string;
  readonly consentStatus: ConsentStatus;
  readonly tripId: string;
  readonly tripStatus: 'SCHEDULED' | 'IN_PROGRESS' | 'EMERGENCY_HALTED';
  readonly stopId: string;
  readonly stopName: string;
  readonly stopSequenceOrder: number;
  readonly stopScheduledOffsetMinutes: number;
  readonly distanceToStopMeters: number | null;
  readonly latestSpeedKmh: number | null;
  readonly boardingStatus: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION';
  readonly lastTelemetryAt: Date | string | null;
  // Optional sensitive fields that might exist on joined DB rows — MUST NEVER be projected
  readonly [extraKey: string]: unknown;
}

/**
 * PARENT projector: strictly filters to `consentStatus === 'GRANTED'` AND `allowedStudentIds`,
 * stripping all sibling/other-student data, raw GPS coordinates, phones, and addresses.
 */
export function projectParentActiveTripsDto(
  rows: readonly RawParentTripRecord[],
  allowedStudentIds: ReadonlySet<string>,
): ParentActiveTripsResponse {
  const childrenTrips = rows
    .filter((row) => row.consentStatus === 'GRANTED' && allowedStudentIds.has(row.studentId))
    .map((row) => {
      const isoUpdated =
        row.lastTelemetryAt instanceof Date
          ? row.lastTelemetryAt.toISOString()
          : typeof row.lastTelemetryAt === 'string'
            ? row.lastTelemetryAt
            : null;

      return {
        studentId: row.studentId,
        studentDisplayName: row.studentDisplayName,
        tripId: row.tripId,
        tripStatus: row.tripStatus,
        assignedStop: {
          stopId: row.stopId,
          stopName: row.stopName,
          sequenceOrder: row.stopSequenceOrder,
        },
        relativeEtaMinutes: computeRelativeEtaMinutes({
          distanceMeters: row.distanceToStopMeters,
          currentSpeedKmh: row.latestSpeedKmh,
          fallbackScheduledOffsetMinutes: row.stopScheduledOffsetMinutes,
        }),
        boardingStatus: row.boardingStatus,
        lastUpdatedAt: isoUpdated,
      };
    });

  return ParentActiveTripsResponseSchema.parse({ childrenTrips });
}

export interface RawDriverHudSource {
  readonly tripId: string;
  readonly tripStatus: 'SCHEDULED' | 'IN_PROGRESS' | 'EMERGENCY_HALTED';
  readonly busId: string;
  readonly registrationNumber: string;
  readonly fleetCode: string;
  readonly capacity: number;
  readonly routeId: string;
  readonly routeName: string;
  readonly direction: 'MORNING' | 'AFTERNOON' | 'SPECIAL';
  readonly stops: ReadonlyArray<{
    readonly stopId: string;
    readonly stopName: string;
    readonly sequenceOrder: number;
    readonly scheduledOffsetMinutes: number;
    readonly geofenceRadiusMeters: number;
    readonly expectedBoardingsCount: number;
    readonly completed?: boolean;
    readonly [extraKey: string]: unknown;
  }>;
  readonly [extraKey: string]: unknown;
}

/**
 * DRIVER projector: emits ONLY own vehicle & next-stop HUD info (stop names & boarding count),
 * stripping student names, student IDs, guardian phones, and home addresses.
 */
export function projectDriverHudDto(source: RawDriverHudSource): DriverHudView {
  const remaining = [...source.stops]
    .filter((s) => !s.completed)
    .sort((a, b) => a.sequenceOrder - b.sequenceOrder);

  const first = remaining[0];
  const nextStop = first
    ? {
        stopId: first.stopId,
        stopName: first.stopName,
        sequenceOrder: first.sequenceOrder,
        scheduledOffsetMinutes: first.scheduledOffsetMinutes,
        geofenceRadiusMeters: first.geofenceRadiusMeters,
        expectedBoardingsCount: first.expectedBoardingsCount,
      }
    : null;

  const upcomingStops = remaining.slice(1).map((stop) => ({
    stopId: stop.stopId,
    stopName: stop.stopName,
    sequenceOrder: stop.sequenceOrder,
    scheduledOffsetMinutes: stop.scheduledOffsetMinutes,
  }));

  return DriverHudViewSchema.parse({
    tripId: source.tripId,
    tripStatus: source.tripStatus,
    vehicle: {
      busId: source.busId,
      registrationNumber: source.registrationNumber,
      fleetCode: source.fleetCode,
      capacity: source.capacity,
    },
    route: {
      routeId: source.routeId,
      routeName: source.routeName,
      direction: source.direction,
    },
    nextStop,
    upcomingStops,
  });
}

export interface RawAttendantRosterSource {
  readonly tripId: string;
  readonly routeId: string;
  readonly routeName: string;
  readonly tripStatus: 'SCHEDULED' | 'IN_PROGRESS';
  readonly stops: ReadonlyArray<{
    readonly stopId: string;
    readonly stopName: string;
    readonly sequenceOrder: number;
    readonly scheduledOffsetMinutes: number;
    readonly [extraKey: string]: unknown;
  }>;
  readonly students: ReadonlyArray<{
    readonly studentId: string;
    readonly studentCode: string;
    readonly displayName: string;
    readonly gradeLevel: string | null;
    readonly pickupStopId: string | null;
    readonly dropoffStopId: string | null;
    readonly assignmentStatus:
      'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION' | 'CANCELLED';
    readonly [extraKey: string]: unknown;
  }>;
  readonly [extraKey: string]: unknown;
}

/**
 * ATTENDANT projector: emits ONLY assigned route stops and student roster for active/scheduled trip,
 * stripping guardian phones/emails, home addresses, and RFID hashes.
 */
export function projectAttendantRosterDto(
  source: RawAttendantRosterSource,
): AttendantTripRosterView {
  return AttendantTripRosterViewSchema.parse({
    tripId: source.tripId,
    routeId: source.routeId,
    routeName: source.routeName,
    tripStatus: source.tripStatus,
    stops: [...source.stops]
      .sort((a, b) => a.sequenceOrder - b.sequenceOrder)
      .map((s) => ({
        stopId: s.stopId,
        stopName: s.stopName,
        sequenceOrder: s.sequenceOrder,
        scheduledOffsetMinutes: s.scheduledOffsetMinutes,
      })),
    roster: source.students.map((st) => ({
      studentId: st.studentId,
      studentCode: st.studentCode,
      displayName: st.displayName,
      gradeLevel: st.gradeLevel,
      pickupStopId: st.pickupStopId,
      dropoffStopId: st.dropoffStopId,
      assignmentStatus: st.assignmentStatus,
    })),
  });
}

export function projectSchoolAdminFleetDto(params: {
  schoolId: string;
  buses: ReadonlyArray<{
    busId: string;
    registrationNumber: string;
    fleetCode: string;
    capacity: number;
    status: 'ACTIVE' | 'MAINTENANCE' | 'RETIRED';
    [extraKey: string]: unknown;
  }>;
  routes: ReadonlyArray<{
    routeId: string;
    name: string;
    code: string;
    direction: 'MORNING' | 'AFTERNOON' | 'SPECIAL';
    isActive: boolean;
    stopCount: number;
    [extraKey: string]: unknown;
  }>;
}): SchoolAdminFleetResponse {
  return SchoolAdminFleetResponseSchema.parse({
    schoolId: params.schoolId,
    buses: params.buses.map((b) => ({
      busId: b.busId,
      registrationNumber: b.registrationNumber,
      fleetCode: b.fleetCode,
      capacity: b.capacity,
      status: b.status,
    })),
    routes: params.routes.map((r) => ({
      routeId: r.routeId,
      name: r.name,
      code: r.code,
      direction: r.direction,
      isActive: r.isActive,
      stopCount: r.stopCount,
    })),
  });
}

export function projectSchoolAdminRosterDto(params: {
  schoolId: string;
  students: ReadonlyArray<{
    studentId: string;
    studentCode: string;
    displayName: string;
    gradeLevel: string | null;
    isActive: boolean;
    consentedGuardiansCount: number;
    [extraKey: string]: unknown;
  }>;
}): SchoolAdminRosterResponse {
  return SchoolAdminRosterResponseSchema.parse({
    schoolId: params.schoolId,
    students: params.students.map((s) => ({
      studentId: s.studentId,
      studentCode: s.studentCode,
      displayName: s.displayName,
      gradeLevel: s.gradeLevel,
      isActive: s.isActive,
      consentedGuardiansCount: s.consentedGuardiansCount,
    })),
  });
}

export function projectSchoolAdminAuditLogsDto(params: {
  schoolId: string;
  auditLogs: ReadonlyArray<{
    id: string;
    actorUserId: string | null;
    actorRole: DbUserRole;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata: Record<string, unknown>;
    createdAt: Date | string;
  }>;
}): SchoolAdminAuditLogsResponse {
  return SchoolAdminAuditLogsResponseSchema.parse({
    schoolId: params.schoolId,
    auditLogs: params.auditLogs.map((log) => ({
      id: log.id,
      actorUserId: log.actorUserId,
      actorRole: log.actorRole,
      action: log.action,
      resourceType: log.resourceType,
      resourceId: log.resourceId,
      metadata: log.metadata,
      createdAt: log.createdAt instanceof Date ? log.createdAt.toISOString() : log.createdAt,
    })),
  });
}

export function projectPlatformHealthMetricsDto(params: {
  generatedAt?: Date | string;
  activeSchoolsCount: number;
  activeBusesCount: number;
  tripsInProgressCount: number;
  telemetryPointsLast24h: number;
  overspeedEventsLast7d: number;
  panicEventsLast7d: number;
  avgFleetSpeedKmhLast7d: number;
}): PlatformHealthMetricsResponse {
  const ts =
    params.generatedAt instanceof Date
      ? params.generatedAt.toISOString()
      : (params.generatedAt ?? new Date().toISOString());

  return PlatformHealthMetricsResponseSchema.parse({
    generatedAt: ts,
    activeSchoolsCount: params.activeSchoolsCount,
    activeBusesCount: params.activeBusesCount,
    tripsInProgressCount: params.tripsInProgressCount,
    telemetryPointsLast24h: params.telemetryPointsLast24h,
    overspeedEventsLast7d: params.overspeedEventsLast7d,
    panicEventsLast7d: params.panicEventsLast7d,
    avgFleetSpeedKmhLast7d: Number(params.avgFleetSpeedKmhLast7d.toFixed(2)),
  });
}
