import { z } from 'zod';
import { IsoTimestampSchema, LatitudeSchema, LongitudeSchema, UuidSchema } from './primitives.js';
import { ConsentStatusSchema, DbUserRoleSchema } from './tenant.js';

export const JWT_ISSUER = 'safari-school-transport';
export const JWT_AUDIENCE = 'safari-api';

/**
 * Validated JWT access-token claims scoped to user, role, school_id, and assigned resources.
 */
export const AccessTokenClaimsSchema = z
  .object({
    sub: UuidSchema,
    role: DbUserRoleSchema,
    school_id: UuidSchema.nullable(),
    assigned_route_ids: z.array(UuidSchema).default([]),
    assigned_bus_ids: z.array(UuidSchema).default([]),
    consented_student_ids: z.array(UuidSchema).default([]),
    jti: UuidSchema,
    iss: z.literal(JWT_ISSUER),
    aud: z.literal(JWT_AUDIENCE),
    iat: z.number().int().optional(),
    exp: z.number().int().optional(),
  })
  .superRefine((claims, ctx) => {
    if (claims.role === 'PLATFORM_ADMIN' && claims.school_id !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['school_id'],
        message: 'PLATFORM_ADMIN access tokens must have school_id = null',
      });
    }
    if (claims.role !== 'PLATFORM_ADMIN' && claims.school_id === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['school_id'],
        message: 'Tenant access tokens require a non-null school_id',
      });
    }
  });
export type AccessTokenClaims = z.infer<typeof AccessTokenClaimsSchema>;

export const PasswordGrantRequestSchema = z
  .object({
    grant_type: z.literal('password'),
    email: z.string().trim().email(),
    password: z.string().min(8).max(200),
    school_slug: z.string().trim().min(2).max(100).optional(),
  })
  .strict();

export const RefreshGrantRequestSchema = z
  .object({
    grant_type: z.literal('refresh_token'),
    refresh_token: z.string().trim().min(32).max(512),
  })
  .strict();

export const OAuthTokenRequestSchema = z.discriminatedUnion('grant_type', [
  PasswordGrantRequestSchema,
  RefreshGrantRequestSchema,
]);
export type OAuthTokenRequest = z.infer<typeof OAuthTokenRequestSchema>;

export const OAuthTokenResponseSchema = z
  .object({
    access_token: z.string().min(16),
    token_type: z.literal('Bearer'),
    expires_in: z.number().int().positive(),
    refresh_token: z.string().min(32),
    scope: z.string().min(1),
  })
  .strict();
export type OAuthTokenResponse = z.infer<typeof OAuthTokenResponseSchema>;

export const OAuthRevokeRequestSchema = z
  .object({
    token: z.string().trim().min(32).max(512).optional(),
    revoke_all: z.boolean().optional(),
  })
  .strict();
export type OAuthRevokeRequest = z.infer<typeof OAuthRevokeRequestSchema>;

// =============================================================================
// Role-Scoped DTO Contracts ("Visibility Without Exposure" — strict allowlists)
// =============================================================================

/**
 * PARENT DTO: ONLY linked + consented children's active trip relative ETA & assigned stop.
 * Strictly forbids raw coordinates, home street addresses, or other students' data.
 */
export const ParentChildTripViewSchema = z
  .object({
    studentId: UuidSchema,
    studentDisplayName: z.string().min(1),
    tripId: UuidSchema,
    tripStatus: z.enum(['SCHEDULED', 'IN_PROGRESS', 'EMERGENCY_HALTED']),
    assignedStop: z
      .object({
        stopId: UuidSchema,
        stopName: z.string().min(1),
        sequenceOrder: z.number().int().min(1),
      })
      .strict(),
    relativeEtaMinutes: z.number().int().min(0).max(240).nullable(),
    boardingStatus: z.enum(['ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'EXCEPTION']),
    lastUpdatedAt: IsoTimestampSchema.nullable(),
  })
  .strict();
export type ParentChildTripView = z.infer<typeof ParentChildTripViewSchema>;

export const ParentActiveTripsResponseSchema = z
  .object({
    childrenTrips: z.array(ParentChildTripViewSchema),
  })
  .strict();
export type ParentActiveTripsResponse = z.infer<typeof ParentActiveTripsResponseSchema>;

/**
 * DRIVER DTO: ONLY own assigned vehicle & next-stop HUD info (stop names & boarding count only,
 * zero student names, zero home addresses, zero guardian PII).
 */
export const DriverStopSummarySchema = z
  .object({
    stopId: UuidSchema,
    stopName: z.string().min(1),
    sequenceOrder: z.number().int().min(1),
    scheduledOffsetMinutes: z.number().int().min(0),
    geofenceRadiusMeters: z.number().positive(),
    expectedBoardingsCount: z.number().int().min(0),
  })
  .strict();
export type DriverStopSummary = z.infer<typeof DriverStopSummarySchema>;

export const DriverHudViewSchema = z
  .object({
    tripId: UuidSchema,
    tripStatus: z.enum(['SCHEDULED', 'IN_PROGRESS', 'EMERGENCY_HALTED']),
    vehicle: z
      .object({
        busId: UuidSchema,
        registrationNumber: z.string().min(1),
        fleetCode: z.string().min(1),
        capacity: z.number().int().positive(),
      })
      .strict(),
    route: z
      .object({
        routeId: UuidSchema,
        routeName: z.string().min(1),
        direction: z.enum(['MORNING', 'AFTERNOON', 'SPECIAL']),
      })
      .strict(),
    nextStop: DriverStopSummarySchema.nullable(),
    upcomingStops: z.array(
      z
        .object({
          stopId: UuidSchema,
          stopName: z.string().min(1),
          sequenceOrder: z.number().int().min(1),
          scheduledOffsetMinutes: z.number().int().min(0),
        })
        .strict(),
    ),
  })
  .strict();
export type DriverHudView = z.infer<typeof DriverHudViewSchema>;

/**
 * ATTENDANT DTO: ONLY assigned route stops and assigned route student roster for active/scheduled trips.
 * Zero guardian contact info, zero home street addresses, zero raw RFID secrets.
 */
export const AttendantRosterStudentSchema = z
  .object({
    studentId: UuidSchema,
    studentCode: z.string().min(1),
    displayName: z.string().min(1),
    gradeLevel: z.string().nullable(),
    pickupStopId: UuidSchema.nullable(),
    dropoffStopId: UuidSchema.nullable(),
    assignmentStatus: z.enum([
      'ASSIGNED',
      'BOARDED',
      'ALIGHTED',
      'ABSENT',
      'EXCEPTION',
      'CANCELLED',
    ]),
  })
  .strict();
export type AttendantRosterStudent = z.infer<typeof AttendantRosterStudentSchema>;

export const AttendantTripRosterViewSchema = z
  .object({
    tripId: UuidSchema,
    routeId: UuidSchema,
    routeName: z.string().min(1),
    tripStatus: z.enum(['SCHEDULED', 'IN_PROGRESS']),
    stops: z.array(
      z
        .object({
          stopId: UuidSchema,
          stopName: z.string().min(1),
          sequenceOrder: z.number().int().min(1),
          scheduledOffsetMinutes: z.number().int().min(0),
        })
        .strict(),
    ),
    roster: z.array(AttendantRosterStudentSchema),
  })
  .strict();
export type AttendantTripRosterView = z.infer<typeof AttendantTripRosterViewSchema>;

export const RecordBoardingRequestSchema = z
  .object({
    studentId: UuidSchema,
    stopId: UuidSchema.optional(),
    idempotencyKey: z.string().trim().min(6).max(128),
    action: z.enum(['BOARDED', 'ALIGHTED', 'ABSENT', 'NO_SHOW', 'EXCEPTION']),
    verificationMethod: z.enum(['RFID', 'NFC', 'QR', 'MANUAL_PIN']),
    verified: z.boolean().default(true),
    overrideFlag: z.boolean().default(false),
    overrideReason: z.string().trim().min(3).max(500).optional(),
    deviceTs: IsoTimestampSchema,
    location: z
      .object({
        lat: LatitudeSchema,
        lng: LongitudeSchema,
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.overrideFlag && (!val.overrideReason || val.overrideReason.trim().length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['overrideReason'],
        message: 'overrideReason is required when overrideFlag is true',
      });
    }
  });
export type RecordBoardingRequest = z.infer<typeof RecordBoardingRequestSchema>;

export const RecordBoardingResponseSchema = z
  .object({
    boardingEventId: UuidSchema,
    tripId: UuidSchema,
    studentId: UuidSchema,
    action: z.enum(['BOARDED', 'ALIGHTED', 'ABSENT', 'NO_SHOW', 'EXCEPTION']),
    verified: z.boolean(),
    overrideFlag: z.boolean(),
    serverTs: IsoTimestampSchema,
    deduplicated: z.boolean(),
  })
  .strict();
export type RecordBoardingResponse = z.infer<typeof RecordBoardingResponseSchema>;

/**
 * SCHOOL_ADMIN DTOs: school fleet, routes, authorized school roster, and school audit logs.
 */
export const SchoolAdminFleetResponseSchema = z
  .object({
    schoolId: UuidSchema,
    buses: z.array(
      z
        .object({
          busId: UuidSchema,
          registrationNumber: z.string().min(1),
          fleetCode: z.string().min(1),
          capacity: z.number().int().positive(),
          status: z.enum(['ACTIVE', 'MAINTENANCE', 'RETIRED']),
        })
        .strict(),
    ),
    routes: z.array(
      z
        .object({
          routeId: UuidSchema,
          name: z.string().min(1),
          code: z.string().min(1),
          direction: z.enum(['MORNING', 'AFTERNOON', 'SPECIAL']),
          isActive: z.boolean(),
          stopCount: z.number().int().min(0),
        })
        .strict(),
    ),
  })
  .strict();
export type SchoolAdminFleetResponse = z.infer<typeof SchoolAdminFleetResponseSchema>;

export const SchoolAdminRosterResponseSchema = z
  .object({
    schoolId: UuidSchema,
    students: z.array(
      z
        .object({
          studentId: UuidSchema,
          studentCode: z.string().min(1),
          displayName: z.string().min(1),
          gradeLevel: z.string().nullable(),
          isActive: z.boolean(),
          consentedGuardiansCount: z.number().int().min(0),
        })
        .strict(),
    ),
  })
  .strict();
export type SchoolAdminRosterResponse = z.infer<typeof SchoolAdminRosterResponseSchema>;

export const SchoolAdminAuditLogsResponseSchema = z
  .object({
    schoolId: UuidSchema,
    auditLogs: z.array(
      z
        .object({
          id: UuidSchema,
          actorUserId: UuidSchema.nullable(),
          actorRole: DbUserRoleSchema,
          action: z.string().min(1),
          resourceType: z.string().min(1),
          resourceId: z.string().min(1),
          metadata: z.record(z.string(), z.unknown()),
          createdAt: IsoTimestampSchema,
        })
        .strict(),
    ),
  })
  .strict();
export type SchoolAdminAuditLogsResponse = z.infer<typeof SchoolAdminAuditLogsResponseSchema>;

export const UpdateGuardianConsentRequestSchema = z
  .object({
    guardianUserId: UuidSchema,
    studentId: UuidSchema,
    consentStatus: ConsentStatusSchema,
  })
  .strict();
export type UpdateGuardianConsentRequest = z.infer<typeof UpdateGuardianConsentRequestSchema>;

/**
 * PLATFORM_ADMIN DTO: aggregated system/fleet health metrics ONLY — zero minor or guardian PII.
 */
export const PlatformHealthMetricsResponseSchema = z
  .object({
    generatedAt: IsoTimestampSchema,
    activeSchoolsCount: z.number().int().min(0),
    activeBusesCount: z.number().int().min(0),
    tripsInProgressCount: z.number().int().min(0),
    telemetryPointsLast24h: z.number().int().min(0),
    overspeedEventsLast7d: z.number().int().min(0),
    panicEventsLast7d: z.number().int().min(0),
    avgFleetSpeedKmhLast7d: z.number().min(0),
  })
  .strict();
export type PlatformHealthMetricsResponse = z.infer<typeof PlatformHealthMetricsResponseSchema>;
