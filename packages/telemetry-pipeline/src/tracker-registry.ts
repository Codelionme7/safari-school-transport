import { withTenantContext } from '@repo/db';
import { UuidSchema } from '@repo/types';
import type { Pool } from 'pg';
import {
  type CanonicalHmacFields,
  hashTrackerToken,
  verifyFrameHmac,
  verifyTrackerToken,
} from './crypto.js';

export interface TrackerAuthRequest {
  readonly schoolId: string;
  readonly busId: string;
  readonly deviceId: string;
  readonly token?: string;
  readonly signature?: string;
  readonly hmacFields?: CanonicalHmacFields;
}

export type TrackerAuthResult =
  | {
      readonly authenticated: true;
      readonly schoolId: string;
      readonly busId: string;
      readonly deviceId: string;
    }
  | {
      readonly authenticated: false;
      readonly reason:
        | 'INVALID_IDENTIFIERS'
        | 'TRACKER_NOT_REGISTERED'
        | 'BUS_INACTIVE'
        | 'DEVICE_MISMATCH'
        | 'MISSING_CREDENTIALS'
        | 'INVALID_CREDENTIALS';
    };

export interface TrackerRegistry {
  authenticate(request: TrackerAuthRequest): Promise<TrackerAuthResult>;
}

export interface RegisteredBusTracker {
  readonly schoolId: string;
  readonly busId: string;
  readonly deviceId: string;
  readonly status: 'ACTIVE' | 'MAINTENANCE' | 'RETIRED';
  readonly tokenHash: string | null;
  readonly sharedSecret?: string;
}

function evaluateRecordAuth(
  record: RegisteredBusTracker | null,
  request: TrackerAuthRequest,
  pepper: string,
): TrackerAuthResult {
  if (!record || record.schoolId !== request.schoolId || record.busId !== request.busId) {
    return { authenticated: false, reason: 'TRACKER_NOT_REGISTERED' };
  }

  if (record.status !== 'ACTIVE') {
    return { authenticated: false, reason: 'BUS_INACTIVE' };
  }

  if (record.deviceId !== request.deviceId) {
    return { authenticated: false, reason: 'DEVICE_MISMATCH' };
  }

  if (request.token && record.tokenHash) {
    const ok = verifyTrackerToken(request.token, record.tokenHash, pepper);
    if (!ok) {
      return { authenticated: false, reason: 'INVALID_CREDENTIALS' };
    }
    return {
      authenticated: true,
      schoolId: record.schoolId,
      busId: record.busId,
      deviceId: record.deviceId,
    };
  }

  if (request.signature && request.hmacFields && record.sharedSecret) {
    const ok = verifyFrameHmac(record.sharedSecret, request.hmacFields, request.signature);
    if (!ok) {
      return { authenticated: false, reason: 'INVALID_CREDENTIALS' };
    }
    return {
      authenticated: true,
      schoolId: record.schoolId,
      busId: record.busId,
      deviceId: record.deviceId,
    };
  }

  return { authenticated: false, reason: 'MISSING_CREDENTIALS' };
}

/**
 * Fast O(1) in-memory tracker credential registry for unit tests and standalone synthetic benchmarks.
 */
export class InMemoryTrackerRegistry implements TrackerRegistry {
  private readonly trackers = new Map<string, RegisteredBusTracker>();

  constructor(private readonly pepper: string) {}

  public registerTracker(params: {
    schoolId: string;
    busId: string;
    deviceId: string;
    rawToken?: string;
    tokenHash?: string;
    sharedSecret?: string;
    status?: 'ACTIVE' | 'MAINTENANCE' | 'RETIRED';
  }): void {
    const key = `${params.schoolId}:${params.busId}`;
    const tokenHash =
      params.tokenHash ?? (params.rawToken ? hashTrackerToken(params.rawToken, this.pepper) : null);

    this.trackers.set(key, {
      schoolId: params.schoolId,
      busId: params.busId,
      deviceId: params.deviceId,
      status: params.status ?? 'ACTIVE',
      tokenHash,
      ...(params.sharedSecret ? { sharedSecret: params.sharedSecret } : {}),
    });
  }

  public async authenticate(request: TrackerAuthRequest): Promise<TrackerAuthResult> {
    if (
      !UuidSchema.safeParse(request.schoolId).success ||
      !UuidSchema.safeParse(request.busId).success ||
      !UuidSchema.safeParse(request.deviceId).success
    ) {
      return { authenticated: false, reason: 'INVALID_IDENTIFIERS' };
    }

    const record = this.trackers.get(`${request.schoolId}:${request.busId}`) ?? null;
    return evaluateRecordAuth(record, request, this.pepper);
  }
}

interface CachedTrackerEntry {
  readonly record: RegisteredBusTracker | null;
  readonly expiresAtMs: number;
}

export interface PostgresTrackerRegistryOptions {
  readonly pool: Pool;
  readonly pepper: string;
  readonly positiveCacheTtlMs?: number;
  readonly negativeCacheTtlMs?: number;
  readonly maxCacheEntries?: number;
}

/**
 * Multi-tenant PostgreSQL RLS-scoped tracker credential verifier with bounded TTL caching.
 */
export class PostgresTrackerRegistry implements TrackerRegistry {
  private readonly pool: Pool;
  private readonly pepper: string;
  private readonly positiveCacheTtlMs: number;
  private readonly negativeCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CachedTrackerEntry>();

  constructor(options: PostgresTrackerRegistryOptions) {
    this.pool = options.pool;
    this.pepper = options.pepper;
    this.positiveCacheTtlMs = options.positiveCacheTtlMs ?? 60_000;
    this.negativeCacheTtlMs = options.negativeCacheTtlMs ?? 10_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 10_000;
  }

  public invalidate(schoolId: string, busId: string): void {
    this.cache.delete(`${schoolId}:${busId}`);
  }

  private setCache(key: string, record: RegisteredBusTracker | null): void {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    const ttl = record ? this.positiveCacheTtlMs : this.negativeCacheTtlMs;
    this.cache.set(key, { record, expiresAtMs: Date.now() + ttl });
  }

  public async authenticate(request: TrackerAuthRequest): Promise<TrackerAuthResult> {
    if (
      !UuidSchema.safeParse(request.schoolId).success ||
      !UuidSchema.safeParse(request.busId).success ||
      !UuidSchema.safeParse(request.deviceId).success
    ) {
      return { authenticated: false, reason: 'INVALID_IDENTIFIERS' };
    }

    const cacheKey = `${request.schoolId}:${request.busId}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    let record: RegisteredBusTracker | null;

    if (cached && cached.expiresAtMs > now) {
      record = cached.record;
    } else {
      record = await withTenantContext(
        this.pool,
        { schoolId: request.schoolId, role: 'SCHOOL_ADMIN' },
        async (client) => {
          const res = await client.query<{
            id: string;
            school_id: string;
            device_id: string;
            status: 'ACTIVE' | 'MAINTENANCE' | 'RETIRED';
            tracker_token_hash: string | null;
          }>(
            `SELECT b.id, b.school_id, b.device_id, b.status, b.tracker_token_hash
             FROM buses b
             JOIN schools s ON s.id = b.school_id
             WHERE b.school_id = $1 AND b.id = $2 AND s.status = 'ACTIVE'
             LIMIT 1`,
            [request.schoolId, request.busId],
          );

          const row = res.rows[0];
          if (!row) {
            return null;
          }

          return {
            schoolId: row.school_id,
            busId: row.id,
            deviceId: row.device_id,
            status: row.status,
            tokenHash: row.tracker_token_hash ? row.tracker_token_hash.trim() : null,
          };
        },
      );
      this.setCache(cacheKey, record);
    }

    return evaluateRecordAuth(record, request, this.pepper);
  }
}
