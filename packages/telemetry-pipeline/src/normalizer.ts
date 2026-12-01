import { randomUUID } from 'node:crypto';
import {
  DoorStateSchema,
  type NormalizedTelemetryRecord,
  NormalizedTelemetryRecordSchema,
  type TelemetryTransport,
  UuidSchema,
} from '@repo/types';
import type { CanonicalHmacFields } from './crypto.js';

export type TelemetryDropReason =
  | 'MALFORMED_JSON'
  | 'NOT_OBJECT'
  | 'SCOPE_MISMATCH'
  | 'INVALID_IDENTIFIERS'
  | 'OUT_OF_RANGE_COORDINATES'
  | 'NULL_ISLAND_COORDINATES'
  | 'INVALID_SPEED_OR_HEADING'
  | 'INVALID_BATTERY'
  | 'INVALID_TIMESTAMP'
  | 'FUTURE_TIMESTAMP_SKEW'
  | 'DUPLICATE_OR_REPLAY';

export type NormalizationOutcome =
  | {
      readonly ok: true;
      readonly record: NormalizedTelemetryRecord;
      readonly authToken?: string;
      readonly signature?: string;
      readonly hmacFields: CanonicalHmacFields;
    }
  | {
      readonly ok: false;
      readonly reason: TelemetryDropReason;
      readonly detail: string;
    };

export interface NormalizerOptions {
  readonly maxSpeedCapKmh?: number;
  readonly maxFutureSkewMs?: number;
  readonly maxPastAgeMs?: number;
  readonly rejectNullIsland?: boolean;
  readonly dedupWindowSize?: number;
  readonly now?: () => Date;
}

function asFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function parseIgnition(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (val === 1 || val === '1' || val === 'on' || val === 'true') return true;
  if (val === 0 || val === '0' || val === 'off' || val === 'false') return false;
  return null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Values < 1e11 are Unix epoch seconds; >= 1e11 are epoch milliseconds.
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Estimates vehicle battery state-of-charge % from millivolts (12V or 24V lead-acid/AGM nominal bus systems).
 */
export function deriveBatteryPctFromMillivolts(batteryMv: number): number {
  if (batteryMv <= 0) return 0;
  // Detect 24V bus electrical system (>= 18,000 mV) vs 12V system
  const [emptyMv, fullMv] = batteryMv >= 18_000 ? [23_200, 27_600] : [11_600, 13_800];
  const ratio = ((batteryMv - emptyMv) / (fullMv - emptyMv)) * 100;
  return Math.round(Math.min(100, Math.max(0, ratio)) * 10) / 10;
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

/**
 * Stateful, zero-throw telemetry payload normalizer with coordinate bounds checking,
 * unit normalization, clock-skew filtering, and per-bus sequence/message-ID deduplication.
 */
export class TelemetryPayloadNormalizer {
  private readonly maxSpeedCapKmh: number;
  private readonly maxFutureSkewMs: number;
  private readonly maxPastAgeMs: number;
  private readonly rejectNullIsland: boolean;
  private readonly dedupWindowSize: number;
  private readonly nowFn: () => Date;
  private readonly seenKeys = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly lastSeqByBus = new Map<string, number>();

  constructor(options: NormalizerOptions = {}) {
    this.maxSpeedCapKmh = options.maxSpeedCapKmh ?? 240;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? 5 * 60 * 1000;
    this.maxPastAgeMs = options.maxPastAgeMs ?? 30 * 24 * 60 * 60 * 1000;
    this.rejectNullIsland = options.rejectNullIsland ?? true;
    this.dedupWindowSize = options.dedupWindowSize ?? 20_000;
    this.nowFn = options.now ?? (() => new Date());
  }

  private rememberDedupKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      return false;
    }
    if (this.seenOrder.length >= this.dedupWindowSize) {
      const evicted = this.seenOrder.shift();
      if (evicted !== undefined) {
        this.seenKeys.delete(evicted);
      }
    }
    this.seenKeys.add(key);
    this.seenOrder.push(key);
    return true;
  }

  /**
   * Checks and commits sequence-number monotonicity and messageId deduplication.
   * Callers performing async credential verification should pass `commitDedup: false` to `normalize()`
   * and invoke `commitReplayGuard()` only after authentication succeeds so unauthenticated packets
   * cannot poison per-bus sequence counters.
   */
  public commitReplayGuard(record: {
    readonly schoolId: string;
    readonly busId: string;
    readonly messageId: string;
    readonly seq: number | null;
  }):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: 'DUPLICATE_OR_REPLAY'; readonly detail: string } {
    const busScopeKey = `${record.schoolId}:${record.busId}`;
    if (record.seq !== null) {
      const highestSeq = this.lastSeqByBus.get(busScopeKey);
      if (highestSeq !== undefined && record.seq < highestSeq - 512) {
        return {
          ok: false,
          reason: 'DUPLICATE_OR_REPLAY',
          detail: `Sequence number ${record.seq} falls behind sliding replay window (highest=${highestSeq})`,
        };
      }
      if (this.seenKeys.has(`${busScopeKey}:seq:${record.seq}`)) {
        return {
          ok: false,
          reason: 'DUPLICATE_OR_REPLAY',
          detail: `Duplicate sequence number ${record.seq} dropped`,
        };
      }
    }

    const dedupKey = `${busScopeKey}:msg:${record.messageId}`;
    if (!this.rememberDedupKey(dedupKey)) {
      return {
        ok: false,
        reason: 'DUPLICATE_OR_REPLAY',
        detail: `Duplicate messageId "${record.messageId}" dropped`,
      };
    }

    if (record.seq !== null) {
      this.rememberDedupKey(`${busScopeKey}:seq:${record.seq}`);
      const prevHighest = this.lastSeqByBus.get(busScopeKey) ?? -1;
      if (record.seq > prevHighest) {
        this.lastSeqByBus.set(busScopeKey, record.seq);
      }
    }

    return { ok: true };
  }

  public normalize(
    rawInput: string | Record<string, unknown>,
    context: {
      transport: TelemetryTransport;
      expectedSchoolId?: string;
      expectedBusId?: string;
      commitDedup?: boolean;
    },
  ): NormalizationOutcome {
    let obj: Record<string, unknown>;
    if (typeof rawInput === 'string') {
      try {
        const parsed: unknown = JSON.parse(rawInput);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, reason: 'NOT_OBJECT', detail: 'Payload JSON root must be an object' };
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        return { ok: false, reason: 'MALFORMED_JSON', detail: 'Invalid JSON syntax' };
      }
    } else if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
      obj = rawInput;
    } else {
      return { ok: false, reason: 'NOT_OBJECT', detail: 'Payload must be an object' };
    }

    const payloadSchoolId = (obj['school_id'] ?? obj['schoolId'] ?? obj['tenantId']) as
      string | undefined;
    const payloadBusId = (obj['bus_id'] ?? obj['busId']) as string | undefined;

    if (
      context.expectedSchoolId &&
      payloadSchoolId !== undefined &&
      payloadSchoolId !== context.expectedSchoolId
    ) {
      return {
        ok: false,
        reason: 'SCOPE_MISMATCH',
        detail: 'Payload school_id mismatches transport topic/session scope',
      };
    }
    if (
      context.expectedBusId &&
      payloadBusId !== undefined &&
      payloadBusId !== context.expectedBusId
    ) {
      return {
        ok: false,
        reason: 'SCOPE_MISMATCH',
        detail: 'Payload bus_id mismatches transport topic/session scope',
      };
    }

    const schoolIdRaw = context.expectedSchoolId ?? payloadSchoolId;
    const busIdRaw = context.expectedBusId ?? payloadBusId;
    const deviceIdRaw = (obj['device_id'] ?? obj['deviceId']) as string | undefined;

    const schoolParsed = UuidSchema.safeParse(schoolIdRaw);
    const busParsed = UuidSchema.safeParse(busIdRaw);
    const deviceParsed = UuidSchema.safeParse(deviceIdRaw);

    if (!schoolParsed.success || !busParsed.success || !deviceParsed.success) {
      return {
        ok: false,
        reason: 'INVALID_IDENTIFIERS',
        detail: 'school_id, bus_id, and device_id must be valid UUIDs',
      };
    }

    const nestedLoc =
      obj['location'] !== null && typeof obj['location'] === 'object'
        ? (obj['location'] as Record<string, unknown>)
        : undefined;

    const lat = asFiniteNumber(obj['lat'] ?? obj['latitude'] ?? nestedLoc?.['lat']);
    const lng = asFiniteNumber(obj['lng'] ?? obj['lon'] ?? obj['longitude'] ?? nestedLoc?.['lng']);

    if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return {
        ok: false,
        reason: 'OUT_OF_RANGE_COORDINATES',
        detail: `Coordinates out of WGS84 bounds: lat=${String(lat)}, lng=${String(lng)}`,
      };
    }

    if (this.rejectNullIsland && Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) {
      return {
        ok: false,
        reason: 'NULL_ISLAND_COORDINATES',
        detail: 'Unfixed (0, 0) Null-Island GPS coordinate dropped',
      };
    }

    const speedRaw = asFiniteNumber(obj['speed'] ?? obj['speed_kmh'] ?? obj['speedKmh'] ?? 0);
    const headingRaw = asFiniteNumber(
      obj['heading'] ?? obj['course'] ?? obj['heading_deg'] ?? obj['headingDeg'] ?? 0,
    );

    if (
      speedRaw === null ||
      speedRaw < 0 ||
      speedRaw > this.maxSpeedCapKmh ||
      headingRaw === null ||
      headingRaw < 0 ||
      headingRaw > 360
    ) {
      return {
        ok: false,
        reason: 'INVALID_SPEED_OR_HEADING',
        detail: `Invalid speed (${String(speedRaw)}) or heading (${String(headingRaw)})`,
      };
    }

    const ignitionParsed = parseIgnition(
      obj['ignition'] ?? obj['ignition_on'] ?? obj['ignitionOn'] ?? true,
    );
    if (ignitionParsed === null) {
      return {
        ok: false,
        reason: 'INVALID_SPEED_OR_HEADING',
        detail: 'Invalid ignition boolean/flag',
      };
    }

    let batteryMv: number | null = null;
    if (obj['battery_mv'] !== undefined || obj['batteryMv'] !== undefined) {
      const mv = asFiniteNumber(obj['battery_mv'] ?? obj['batteryMv']);
      if (mv === null || !Number.isInteger(Math.round(mv)) || mv < 0 || mv > 60_000) {
        return {
          ok: false,
          reason: 'INVALID_BATTERY',
          detail: 'battery_mv must be between 0 and 60000 mV',
        };
      }
      batteryMv = Math.round(mv);
    }

    let batteryPct: number | undefined;
    if (obj['battery_pct'] !== undefined || obj['batteryPct'] !== undefined) {
      const pct = asFiniteNumber(obj['battery_pct'] ?? obj['batteryPct']);
      if (pct === null || pct < 0 || pct > 100) {
        return {
          ok: false,
          reason: 'INVALID_BATTERY',
          detail: 'battery_pct must be between 0 and 100',
        };
      }
      batteryPct = roundTo(pct, 1);
    } else if (batteryMv !== null) {
      batteryPct = deriveBatteryPctFromMillivolts(batteryMv);
    }

    const rawDeviceTs = obj['device_ts'] ?? obj['deviceTs'] ?? obj['recordedAt'] ?? obj['ts'];
    const deviceTsMs = parseTimestampMs(rawDeviceTs);
    if (deviceTsMs === null) {
      return {
        ok: false,
        reason: 'INVALID_TIMESTAMP',
        detail: 'device_ts is missing or unparseable',
      };
    }

    const now = this.nowFn();
    const nowMs = now.getTime();
    if (deviceTsMs > nowMs + this.maxFutureSkewMs) {
      return {
        ok: false,
        reason: 'FUTURE_TIMESTAMP_SKEW',
        detail: 'device_ts exceeds maximum allowed future clock skew',
      };
    }
    if (deviceTsMs < nowMs - this.maxPastAgeMs) {
      return {
        ok: false,
        reason: 'INVALID_TIMESTAMP',
        detail: 'device_ts is older than maximum allowed retention window',
      };
    }

    let seq: number | null = null;
    if (obj['seq'] !== undefined && obj['seq'] !== null) {
      const parsedSeq = asFiniteNumber(obj['seq']);
      if (parsedSeq === null || !Number.isInteger(parsedSeq) || parsedSeq < 0) {
        return {
          ok: false,
          reason: 'INVALID_IDENTIFIERS',
          detail: 'seq must be a non-negative integer',
        };
      }
      seq = parsedSeq;
    }

    const rawMsgId = (obj['message_id'] ?? obj['messageId'] ?? obj['eventId']) as
      string | undefined;
    const messageId =
      typeof rawMsgId === 'string' && rawMsgId.trim().length > 0
        ? rawMsgId.trim().slice(0, 128)
        : seq !== null
          ? `${busParsed.data}:seq:${seq}`
          : randomUUID();

    if (context.commitDedup !== false) {
      const replayCheck = this.commitReplayGuard({
        schoolId: schoolParsed.data,
        busId: busParsed.data,
        messageId,
        seq,
      });
      if (!replayCheck.ok) {
        return replayCheck;
      }
    }

    const tripIdCandidate = (obj['trip_id'] ?? obj['tripId']) as string | undefined;
    const tripParsed =
      tripIdCandidate !== undefined ? UuidSchema.safeParse(tripIdCandidate) : undefined;

    const doorRaw = (obj['door_state'] ?? obj['doorState'] ?? 'unknown') as unknown;
    const doorParsed = DoorStateSchema.safeParse(doorRaw);
    const doorState = doorParsed.success ? doorParsed.data : 'unknown';

    const panicRaw = obj['panic'] ?? obj['panic_button_pressed'] ?? obj['panicButtonPressed'];
    const panicButtonPressed = panicRaw === true || panicRaw === 1 || panicRaw === '1';

    const accuracyRaw = asFiniteNumber(
      obj['accuracy_meters'] ?? obj['accuracyMeters'] ?? nestedLoc?.['accuracyMeters'],
    );
    const altitudeRaw = asFiniteNumber(
      obj['altitude_meters'] ?? obj['altitudeMeters'] ?? nestedLoc?.['altitudeMeters'],
    );

    const normalizedLat = roundTo(lat, 6);
    const normalizedLng = roundTo(lng, 6);
    const deviceTsIso = new Date(deviceTsMs).toISOString();

    const record: NormalizedTelemetryRecord = NormalizedTelemetryRecordSchema.parse({
      schemaVersion: '1.0',
      messageId,
      seq,
      schoolId: schoolParsed.data,
      busId: busParsed.data,
      deviceId: deviceParsed.data,
      ...(tripParsed?.success ? { tripId: tripParsed.data } : {}),
      transport: context.transport,
      lat: normalizedLat,
      lng: normalizedLng,
      speedKmh: roundTo(speedRaw, 2),
      headingDeg: roundTo(headingRaw % 360 === 0 && headingRaw === 360 ? 0 : headingRaw, 2),
      ignitionOn: ignitionParsed,
      batteryMv,
      ...(batteryPct !== undefined ? { batteryPct } : {}),
      ...(accuracyRaw !== null && accuracyRaw >= 0 && accuracyRaw <= 5000
        ? { accuracyMeters: roundTo(accuracyRaw, 1) }
        : {}),
      ...(altitudeRaw !== null && altitudeRaw >= -500 && altitudeRaw <= 9000
        ? { altitudeMeters: roundTo(altitudeRaw, 1) }
        : {}),
      doorState,
      panicButtonPressed,
      synthetic: Boolean(obj['synthetic']),
      deviceTs: deviceTsIso,
      ingestedAt: now.toISOString(),
    });

    const authNested =
      obj['auth'] !== null && typeof obj['auth'] === 'object'
        ? (obj['auth'] as Record<string, unknown>)
        : undefined;
    const authToken = (obj['token'] ?? authNested?.['token']) as string | undefined;
    const signature = (obj['signature'] ?? authNested?.['signature']) as string | undefined;

    const idOrSeq = seq !== null ? String(seq) : messageId;
    const hmacFields: CanonicalHmacFields = {
      schoolId: record.schoolId,
      busId: record.busId,
      deviceId: record.deviceId,
      idOrSeq,
      deviceTs:
        typeof rawDeviceTs === 'string' || typeof rawDeviceTs === 'number'
          ? rawDeviceTs
          : deviceTsIso,
      lat: normalizedLat,
      lng: normalizedLng,
    };

    return {
      ok: true,
      record,
      ...(typeof authToken === 'string' ? { authToken } : {}),
      ...(typeof signature === 'string' ? { signature } : {}),
      hmacFields,
    };
  }
}
