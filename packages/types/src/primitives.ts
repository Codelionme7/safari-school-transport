import { z } from 'zod';

/**
 * Canonical UUID validator used across all tenant, fleet, student, and event identifiers.
 */
export const UuidSchema = z.string().uuid();
export type Uuid = z.infer<typeof UuidSchema>;

export const TenantIdSchema = UuidSchema.brand<'TenantId'>();
export type TenantId = z.infer<typeof TenantIdSchema>;

export const SchoolIdSchema = UuidSchema.brand<'SchoolId'>();
export type SchoolId = z.infer<typeof SchoolIdSchema>;

export const BusIdSchema = UuidSchema.brand<'BusId'>();
export type BusId = z.infer<typeof BusIdSchema>;

export const DeviceIdSchema = UuidSchema.brand<'DeviceId'>();
export type DeviceId = z.infer<typeof DeviceIdSchema>;

export const RouteIdSchema = UuidSchema.brand<'RouteId'>();
export type RouteId = z.infer<typeof RouteIdSchema>;

export const StopIdSchema = UuidSchema.brand<'StopId'>();
export type StopId = z.infer<typeof StopIdSchema>;

export const TripIdSchema = UuidSchema.brand<'TripId'>();
export type TripId = z.infer<typeof TripIdSchema>;

export const StudentIdSchema = UuidSchema.brand<'StudentId'>();
export type StudentId = z.infer<typeof StudentIdSchema>;

export const GuardianIdSchema = UuidSchema.brand<'GuardianId'>();
export type GuardianId = z.infer<typeof GuardianIdSchema>;

export const DriverIdSchema = UuidSchema.brand<'DriverId'>();
export type DriverId = z.infer<typeof DriverIdSchema>;

export const AlertIdSchema = UuidSchema.brand<'AlertId'>();
export type AlertId = z.infer<typeof AlertIdSchema>;

export const CorrelationIdSchema = UuidSchema.brand<'CorrelationId'>();
export type CorrelationId = z.infer<typeof CorrelationIdSchema>;

/**
 * Strict ISO-8601 UTC/offset datetime string.
 */
export const IsoTimestampSchema = z.string().datetime({ offset: true });
export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>;

/**
 * E.164 international phone number format (e.g. +254712345678).
 */
export const E164PhoneSchema = z
  .string()
  .regex(/^\+[1-9]\d{6,14}$/, 'Phone number must be valid E.164 format');
export type E164Phone = z.infer<typeof E164PhoneSchema>;

export const LatitudeSchema = z.number().finite().min(-90).max(90);
export type Latitude = z.infer<typeof LatitudeSchema>;

export const LongitudeSchema = z.number().finite().min(-180).max(180);
export type Longitude = z.infer<typeof LongitudeSchema>;

export const CoordinatesSchema = z.object({
  lat: LatitudeSchema,
  lng: LongitudeSchema,
});
export type Coordinates = z.infer<typeof CoordinatesSchema>;

/**
 * GeoJSON Position [longitude, latitude] (optional altitude as 3rd coordinate).
 */
export const GeoJsonPositionSchema = z
  .tuple([LongitudeSchema, LatitudeSchema])
  .or(z.tuple([LongitudeSchema, LatitudeSchema, z.number().finite()]));
export type GeoJsonPosition = z.infer<typeof GeoJsonPositionSchema>;

export const GeoJsonPointSchema = z.object({
  type: z.literal('Point'),
  coordinates: GeoJsonPositionSchema,
});
export type GeoJsonPoint = z.infer<typeof GeoJsonPointSchema>;

const LinearRingSchema = z
  .array(GeoJsonPositionSchema)
  .min(4, 'GeoJSON polygon ring must have at least 4 positions')
  .refine(
    (ring) => {
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (!first || !last) return false;
      return first[0] === last[0] && first[1] === last[1];
    },
    { message: 'GeoJSON polygon ring must be closed (first and last positions must match)' },
  );

export const GeoJsonPolygonSchema = z.object({
  type: z.literal('Polygon'),
  coordinates: z.array(LinearRingSchema).min(1),
});
export type GeoJsonPolygon = z.infer<typeof GeoJsonPolygonSchema>;
