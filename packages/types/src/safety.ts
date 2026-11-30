import { z } from 'zod';
import {
  CoordinatesSchema,
  GeoJsonPolygonSchema,
  IsoTimestampSchema,
  UuidSchema,
} from './primitives.js';

export const SafetyAlertTypeSchema = z.enum([
  'panic_button',
  'overspeed',
  'route_deviation',
  'geofence_entry',
  'geofence_exit',
  'door_open_in_motion',
  'unscheduled_stop',
  'device_offline',
  'child_left_behind',
]);
export type SafetyAlertType = z.infer<typeof SafetyAlertTypeSchema>;

export const AlertSeveritySchema = z.enum(['info', 'warning', 'high', 'critical']);
export type AlertSeverity = z.infer<typeof AlertSeveritySchema>;

export const SafetyAlertStatusSchema = z.enum([
  'open',
  'acknowledged',
  'escalated',
  'resolved',
]);
export type SafetyAlertStatus = z.infer<typeof SafetyAlertStatusSchema>;

export const SafetyAlertSchema = z.object({
  alertId: UuidSchema,
  tenantId: UuidSchema,
  schoolId: UuidSchema,
  busId: UuidSchema,
  tripId: UuidSchema.optional(),
  type: SafetyAlertTypeSchema,
  severity: AlertSeveritySchema,
  status: SafetyAlertStatusSchema,
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(1000),
  location: CoordinatesSchema.optional(),
  triggeredAt: IsoTimestampSchema,
  acknowledgedAt: IsoTimestampSchema.optional(),
  resolvedAt: IsoTimestampSchema.optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type SafetyAlert = z.infer<typeof SafetyAlertSchema>;

export const BoardingActionSchema = z.enum(['boarded', 'alighted', 'absent', 'no_show']);
export type BoardingAction = z.infer<typeof BoardingActionSchema>;

export const BoardingVerificationMethodSchema = z.enum(['rfid', 'nfc', 'qr', 'manual_pin']);
export type BoardingVerificationMethod = z.infer<typeof BoardingVerificationMethodSchema>;

export const BoardingEventSchema = z.object({
  eventId: UuidSchema,
  tenantId: UuidSchema,
  schoolId: UuidSchema,
  tripId: UuidSchema,
  busId: UuidSchema,
  studentId: UuidSchema,
  stopId: UuidSchema.optional(),
  action: BoardingActionSchema,
  verificationMethod: BoardingVerificationMethodSchema,
  recordedByActorId: UuidSchema,
  recordedAt: IsoTimestampSchema,
  location: CoordinatesSchema,
});
export type BoardingEvent = z.infer<typeof BoardingEventSchema>;

export const TripStatusSchema = z.enum([
  'scheduled',
  'in_progress',
  'completed',
  'cancelled',
  'emergency_halted',
]);
export type TripStatus = z.infer<typeof TripStatusSchema>;

export const TripSummarySchema = z.object({
  tripId: UuidSchema,
  tenantId: UuidSchema,
  schoolId: UuidSchema,
  routeId: UuidSchema,
  busId: UuidSchema,
  driverId: UuidSchema,
  status: TripStatusSchema,
  scheduledDepartureAt: IsoTimestampSchema,
  actualDepartureAt: IsoTimestampSchema.optional(),
  completedAt: IsoTimestampSchema.optional(),
});
export type TripSummary = z.infer<typeof TripSummarySchema>;

export const GeofenceZoneTypeSchema = z.enum([
  'school_campus',
  'bus_stop',
  'speed_zone',
  'restricted_area',
]);
export type GeofenceZoneType = z.infer<typeof GeofenceZoneTypeSchema>;

export const GeofenceZoneSchema = z.object({
  zoneId: UuidSchema,
  tenantId: UuidSchema,
  schoolId: UuidSchema.optional(),
  name: z.string().min(1).max(120),
  type: GeofenceZoneTypeSchema,
  speedLimitKmh: z.number().finite().positive().max(160).optional(),
  boundary: GeoJsonPolygonSchema,
  active: z.boolean().default(true),
});
export type GeofenceZone = z.infer<typeof GeofenceZoneSchema>;
