import { z } from 'zod';
import {
  IsoTimestampSchema,
  LatitudeSchema,
  LongitudeSchema,
  UuidSchema,
} from './primitives.js';

export const DoorStateSchema = z.enum(['open', 'closed', 'unknown']);
export type DoorState = z.infer<typeof DoorStateSchema>;

export const TelemetryLocationSchema = z.object({
  lat: LatitudeSchema,
  lng: LongitudeSchema,
  altitudeMeters: z.number().finite().min(-500).max(9000).optional(),
  accuracyMeters: z.number().finite().min(0).max(5000).optional(),
});
export type TelemetryLocation = z.infer<typeof TelemetryLocationSchema>;

export const TelemetryEventSchema = z.object({
  schemaVersion: z.literal('1.0'),
  eventId: UuidSchema,
  tenantId: UuidSchema,
  busId: UuidSchema,
  deviceId: UuidSchema,
  tripId: UuidSchema.optional(),
  recordedAt: IsoTimestampSchema,
  receivedAt: IsoTimestampSchema.optional(),
  location: TelemetryLocationSchema,
  speedKmh: z.number().finite().min(0).max(240),
  headingDeg: z.number().finite().min(0).max(360),
  ignitionOn: z.boolean(),
  odometerKm: z.number().finite().min(0).optional(),
  batteryPct: z.number().finite().min(0).max(100).optional(),
  fuelPct: z.number().finite().min(0).max(100).optional(),
  doorState: DoorStateSchema,
  panicButtonPressed: z.boolean(),
  seatOccupancyCount: z.number().int().min(0).max(120).optional(),
  synthetic: z.boolean().default(false),
});
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;

export const TelemetryBatchSchema = z.object({
  events: z.array(TelemetryEventSchema).min(1).max(500),
});
export type TelemetryBatch = z.infer<typeof TelemetryBatchSchema>;

export const DEFAULT_MQTT_TOPIC_PREFIX = 'safari/v1';

/**
 * Matches a single safe MQTT topic segment (no wildcards `+`, `#`, or whitespace).
 */
export const MQTT_TOPIC_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function normalizePrefix(prefix: string): string {
  return prefix.replace(/^\/+|\/+$/g, '');
}

/**
 * Builds a canonical MQTT telemetry topic: `<prefix>/tenants/<tenantId>/buses/<busId>/telemetry`.
 */
export function buildTelemetryTopic(
  tenantId: string,
  busId: string,
  prefix: string = DEFAULT_MQTT_TOPIC_PREFIX,
): string {
  const validTenantId = UuidSchema.parse(tenantId);
  const validBusId = UuidSchema.parse(busId);
  const cleanPrefix = normalizePrefix(prefix);
  const segments = cleanPrefix.split('/').filter(Boolean);

  if (segments.length === 0 || segments.some((seg) => !MQTT_TOPIC_SEGMENT_REGEX.test(seg))) {
    throw new Error(`Invalid MQTT topic prefix: "${prefix}"`);
  }

  return `${cleanPrefix}/tenants/${validTenantId}/buses/${validBusId}/telemetry`;
}

export interface ParsedTelemetryTopic {
  tenantId: string;
  busId: string;
}

/**
 * Parses and validates an incoming MQTT telemetry topic, rejecting wildcards or extra segments.
 */
export function parseTelemetryTopic(
  topic: string,
  prefix: string = DEFAULT_MQTT_TOPIC_PREFIX,
): ParsedTelemetryTopic | null {
  if (!topic || topic.includes('+') || topic.includes('#')) {
    return null;
  }

  const cleanPrefix = normalizePrefix(prefix);
  const prefixSegments = cleanPrefix.split('/').filter(Boolean);
  const topicSegments = topic.split('/');

  // Expected layout: [...prefixSegments, 'tenants', tenantId, 'buses', busId, 'telemetry']
  if (topicSegments.length !== prefixSegments.length + 5) {
    return null;
  }

  for (let i = 0; i < prefixSegments.length; i++) {
    if (topicSegments[i] !== prefixSegments[i]) {
      return null;
    }
  }

  const offset = prefixSegments.length;
  if (
    topicSegments[offset] !== 'tenants' ||
    topicSegments[offset + 2] !== 'buses' ||
    topicSegments[offset + 4] !== 'telemetry'
  ) {
    return null;
  }

  const tenantResult = UuidSchema.safeParse(topicSegments[offset + 1]);
  const busResult = UuidSchema.safeParse(topicSegments[offset + 3]);

  if (!tenantResult.success || !busResult.success) {
    return null;
  }

  return {
    tenantId: tenantResult.data,
    busId: busResult.data,
  };
}
