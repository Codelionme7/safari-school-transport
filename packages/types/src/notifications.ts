import { z } from 'zod';
import { JourneyDomainEventTypeSchema, JourneyStateSchema } from './journey.js';
import {
  CoordinatesSchema,
  IsoTimestampSchema,
  LatitudeSchema,
  LongitudeSchema,
  UuidSchema,
} from './primitives.js';

export const NotificationChannelSchema = z.enum(['sms', 'push', 'email', 'webhook']);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

export const NotificationPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);
export type NotificationPriority = z.infer<typeof NotificationPrioritySchema>;

export const NotificationStatusSchema = z.enum(['queued', 'dispatched', 'delivered', 'failed']);
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>;

export const NotificationDispatchSchema = z.object({
  notificationId: UuidSchema,
  tenantId: UuidSchema,
  recipientActorId: UuidSchema,
  channel: NotificationChannelSchema,
  priority: NotificationPrioritySchema,
  status: NotificationStatusSchema,
  templateKey: z.string().min(1).max(100),
  correlationId: UuidSchema,
  createdAt: IsoTimestampSchema,
  dispatchedAt: IsoTimestampSchema.optional(),
});
export type NotificationDispatch = z.infer<typeof NotificationDispatchSchema>;

// =============================================================================
// Step 6: Offline-First Attendant Boarding / Drop-off Confirmation Contracts
// =============================================================================

export const AttendantBoardingEventTypeSchema = z.enum([
  'BOARDED',
  'ALIGHTED',
  'NO_SHOW',
  'EXCEPTION',
]);
export type AttendantBoardingEventType = z.infer<typeof AttendantBoardingEventTypeSchema>;

export const EffectiveStudentBoardingStatusSchema = z.enum([
  'ASSIGNED',
  'BOARDED',
  'ALIGHTED',
  'ABSENT',
  'EXCEPTION',
  'CANCELLED',
]);
export type EffectiveStudentBoardingStatus = z.infer<typeof EffectiveStudentBoardingStatusSchema>;

export const OfflineBoardingConfirmationSchema = z
  .object({
    idempotency_key: z.string().trim().min(6).max(128),
    trip_id: UuidSchema,
    student_id: UuidSchema,
    event_type: AttendantBoardingEventTypeSchema,
    device_ts: IsoTimestampSchema,
    stop_id: UuidSchema.optional(),
    verification_method: z.enum(['RFID', 'NFC', 'QR', 'MANUAL_PIN']).default('RFID'),
    verified: z.boolean().default(true),
    override_flag: z.boolean().default(false),
    override_reason: z.string().trim().min(3).max(500).optional(),
    exception_code: z.string().trim().min(2).max(64).optional(),
    exception_notes: z.string().trim().min(3).max(500).optional(),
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
    if (val.override_flag && (!val.override_reason || val.override_reason.trim().length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['override_reason'],
        message: 'override_reason is required when override_flag is true',
      });
    }
  });
export type OfflineBoardingConfirmation = z.infer<typeof OfflineBoardingConfirmationSchema>;

export const OfflineBoardingBatchRequestSchema = z
  .object({
    events: z.array(OfflineBoardingConfirmationSchema).min(1).max(200),
  })
  .strict();
export type OfflineBoardingBatchRequest = z.infer<typeof OfflineBoardingBatchRequestSchema>;

export const BoardingConfirmationReceiptSchema = z
  .object({
    boarding_event_id: UuidSchema,
    idempotency_key: z.string().min(6).max(128),
    trip_id: UuidSchema,
    student_id: UuidSchema,
    event_type: AttendantBoardingEventTypeSchema,
    effective_student_status: EffectiveStudentBoardingStatusSchema,
    applied_to_current_state: z.boolean(),
    superseded_by_newer_event: z.boolean(),
    clock_skew_clamped: z.boolean(),
    device_ts: IsoTimestampSchema,
    server_ts: IsoTimestampSchema,
    deduplicated: z.boolean(),
  })
  .strict();
export type BoardingConfirmationReceipt = z.infer<typeof BoardingConfirmationReceiptSchema>;

export const OfflineBoardingBatchResponseSchema = z
  .object({
    synced_count: z.number().int().min(0),
    deduplicated_count: z.number().int().min(0),
    superseded_count: z.number().int().min(0),
    server_ts: IsoTimestampSchema,
    results: z.array(BoardingConfirmationReceiptSchema),
  })
  .strict();
export type OfflineBoardingBatchResponse = z.infer<typeof OfflineBoardingBatchResponseSchema>;

// =============================================================================
// Step 6: Guardian Notification Preferences, Domain Events & Scoped WebSockets
// =============================================================================

export const HHMMTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected 24-hour HH:MM time string');

export const GuardianNotificationPreferencesSchema = z
  .object({
    pushEnabled: z.boolean().default(true),
    smsFallbackEnabled: z.boolean().default(true),
    quietHoursEnabled: z.boolean().default(true),
    quietHoursStart: HHMMTimeSchema.default('21:00'),
    quietHoursEnd: HHMMTimeSchema.default('06:00'),
    timezone: z.string().trim().min(2).max(64).default('Africa/Nairobi'),
    criticalBypassQuietHours: z.boolean().default(false),
    fcmToken: z.string().trim().min(8).max(512).nullable().optional(),
    apnsToken: z.string().trim().min(8).max(512).nullable().optional(),
  })
  .strict();
export type GuardianNotificationPreferences = z.infer<typeof GuardianNotificationPreferencesSchema>;

export const BoardingDomainEventTypeSchema = z.enum([
  'STUDENT_BOARDED',
  'STUDENT_ALIGHTED',
  'STUDENT_NO_SHOW',
  'STUDENT_BOARDING_EXCEPTION',
]);
export type BoardingDomainEventType = z.infer<typeof BoardingDomainEventTypeSchema>;

export const DispatchableEventTypeSchema = z.union([
  JourneyDomainEventTypeSchema,
  BoardingDomainEventTypeSchema,
]);
export type DispatchableEventType = z.infer<typeof DispatchableEventTypeSchema>;

export const NotificationStreamEventSchema = z
  .object({
    eventId: UuidSchema,
    idempotencyKey: z.string().trim().min(6).max(180),
    eventType: DispatchableEventTypeSchema,
    schoolId: UuidSchema,
    tripId: UuidSchema,
    routeId: UuidSchema.optional(),
    busId: UuidSchema.optional(),
    studentId: UuidSchema.optional(),
    studentDisplayName: z.string().min(1).max(160).optional(),
    stopId: UuidSchema.optional(),
    stopName: z.string().min(1).max(120).optional(),
    previousState: JourneyStateSchema.optional(),
    currentState: JourneyStateSchema.optional(),
    boardingStatus: EffectiveStudentBoardingStatusSchema.optional(),
    occurredAt: IsoTimestampSchema,
    location: CoordinatesSchema.optional(),
    etaMinutes: z.number().int().min(0).max(240).optional(),
    delayMinutes: z.number().int().min(-180).max(600).optional(),
    corridorDistanceMeters: z.number().finite().min(0).optional(),
    metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  })
  .strict();
export type NotificationStreamEvent = z.infer<typeof NotificationStreamEventSchema>;

/**
 * PARENT WebSocket frame ("Visibility Without Exposure"):
 * Strictly forbids raw GPS coordinates, speeds, corridor distances, home addresses, or other students.
 */
export const ParentWebSocketFrameSchema = z
  .object({
    type: z.literal('PARENT_TRIP_UPDATE'),
    eventType: DispatchableEventTypeSchema,
    tripId: UuidSchema,
    studentId: UuidSchema,
    studentDisplayName: z.string().min(1),
    tripStatus: z.enum(['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'EMERGENCY_HALTED']),
    boardingStatus: z.enum(['ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'EXCEPTION']),
    stopName: z.string().min(1).nullable(),
    relativeEtaMinutes: z.number().int().min(0).max(240).nullable(),
    occurredAt: IsoTimestampSchema,
  })
  .strict();
export type ParentWebSocketFrame = z.infer<typeof ParentWebSocketFrameSchema>;

/**
 * DRIVER WebSocket frame: vehicle/route/stop operational HUD only — zero student PII.
 */
export const DriverWebSocketFrameSchema = z
  .object({
    type: z.literal('DRIVER_TRIP_UPDATE'),
    eventType: JourneyDomainEventTypeSchema,
    tripId: UuidSchema,
    busId: UuidSchema,
    routeId: UuidSchema,
    currentState: JourneyStateSchema,
    stopId: UuidSchema.nullable(),
    stopName: z.string().min(1).nullable(),
    etaMinutes: z.number().int().min(0).max(240).nullable(),
    delayMinutes: z.number().int().min(-180).max(600).nullable(),
    occurredAt: IsoTimestampSchema,
  })
  .strict();
export type DriverWebSocketFrame = z.infer<typeof DriverWebSocketFrameSchema>;

/**
 * ATTENDANT WebSocket frame: assigned trip roster & stop updates only — zero guardian contact PII.
 */
export const AttendantWebSocketFrameSchema = z
  .object({
    type: z.literal('ATTENDANT_ROSTER_UPDATE'),
    eventType: DispatchableEventTypeSchema,
    tripId: UuidSchema,
    routeId: UuidSchema.nullable(),
    currentState: JourneyStateSchema.nullable(),
    studentId: UuidSchema.nullable(),
    studentDisplayName: z.string().min(1).nullable(),
    boardingStatus: EffectiveStudentBoardingStatusSchema.nullable(),
    stopId: UuidSchema.nullable(),
    stopName: z.string().min(1).nullable(),
    occurredAt: IsoTimestampSchema,
  })
  .strict();
export type AttendantWebSocketFrame = z.infer<typeof AttendantWebSocketFrameSchema>;

/**
 * SCHOOL_ADMIN WebSocket frame: full tenant-scoped operational visibility for own school only.
 */
export const SchoolAdminWebSocketFrameSchema = z
  .object({
    type: z.literal('ADMIN_FLEET_UPDATE'),
    eventType: DispatchableEventTypeSchema,
    schoolId: UuidSchema,
    tripId: UuidSchema,
    routeId: UuidSchema.nullable(),
    busId: UuidSchema.nullable(),
    currentState: JourneyStateSchema.nullable(),
    studentId: UuidSchema.nullable(),
    boardingStatus: EffectiveStudentBoardingStatusSchema.nullable(),
    stopId: UuidSchema.nullable(),
    stopName: z.string().min(1).nullable(),
    etaMinutes: z.number().int().min(0).max(240).nullable(),
    delayMinutes: z.number().int().min(-180).max(600).nullable(),
    corridorDistanceMeters: z.number().finite().min(0).nullable(),
    occurredAt: IsoTimestampSchema,
  })
  .strict();
export type SchoolAdminWebSocketFrame = z.infer<typeof SchoolAdminWebSocketFrameSchema>;
