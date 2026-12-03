import { z } from 'zod';
import { CoordinatesSchema, IsoTimestampSchema, UuidSchema } from './primitives.js';

export const JourneyStateSchema = z.enum([
  'SCHEDULED',
  'EN_ROUTE_PICKUP',
  'APPROACHING_STOP',
  'AT_STOP',
  'BOARDING_WINDOW',
  'EN_ROUTE_SCHOOL',
  'COMPLETED',
  'CANCELLED',
  'EXCEPTION_DELAY',
  'EXCEPTION_DEVIATION',
  'EXCEPTION_GPS_LOSS',
]);
export type JourneyState = z.infer<typeof JourneyStateSchema>;

export const StopVisitStateSchema = z.enum([
  'PENDING',
  'APPROACHING',
  'ARRIVED',
  'BOARDING',
  'DEPARTED',
  'SKIPPED',
]);
export type StopVisitState = z.infer<typeof StopVisitStateSchema>;

export const JourneyDomainEventTypeSchema = z.enum([
  'JOURNEY_STARTED',
  'BUS_APPROACHING',
  'BUS_ARRIVED_STOP',
  'BOARDING_WINDOW_OPENED',
  'BUS_DEPARTED_STOP',
  'EN_ROUTE_SCHOOL',
  'JOURNEY_COMPLETED',
  'TRIP_DELAYED',
  'TRIP_DELAY_RESOLVED',
  'ROUTE_DEVIATED',
  'ROUTE_RESUMED',
  'GPS_SIGNAL_LOST',
  'GPS_SIGNAL_RESTORED',
]);
export type JourneyDomainEventType = z.infer<typeof JourneyDomainEventTypeSchema>;

export const StopEtaEstimateSchema = z
  .object({
    stopId: UuidSchema,
    stopName: z.string().min(1).max(120),
    sequenceOrder: z.number().int().min(1),
    isSchoolTerminal: z.boolean(),
    distanceMeters: z.number().finite().min(0),
    etaMinutes: z.number().int().min(0).max(240),
    scheduledArrivalAt: IsoTimestampSchema,
    delayMinutes: z.number().int().min(-180).max(600),
  })
  .strict();
export type StopEtaEstimate = z.infer<typeof StopEtaEstimateSchema>;

export const JourneyDomainEventSchema = z
  .object({
    eventId: UuidSchema,
    idempotencyKey: z.string().trim().min(8).max(160),
    eventType: JourneyDomainEventTypeSchema,
    schoolId: UuidSchema,
    tripId: UuidSchema,
    routeId: UuidSchema,
    busId: UuidSchema,
    stopId: UuidSchema.optional(),
    stopName: z.string().min(1).max(120).optional(),
    previousState: JourneyStateSchema,
    currentState: JourneyStateSchema,
    occurredAt: IsoTimestampSchema,
    location: CoordinatesSchema.optional(),
    etaMinutes: z.number().int().min(0).max(240).optional(),
    delayMinutes: z.number().int().min(-180).max(600).optional(),
    corridorDistanceMeters: z.number().finite().min(0).optional(),
    metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  })
  .strict();
export type JourneyDomainEvent = z.infer<typeof JourneyDomainEventSchema>;
