import type { Redis } from 'ioredis';

export type AlertGateDecision = 'ALLOWED' | 'DUPLICATE' | 'RATE_LIMITED';

export interface CheckAlertGateParams {
  readonly schoolId: string;
  readonly guardianUserId: string;
  readonly dedupKey: string;
  readonly dedupTtlSeconds: number;
  readonly maxPerWindow: number;
  readonly windowSeconds: number;
  readonly nowMs?: number;
}

export interface AlertDedupAndRateLimiter {
  checkAndClaim(params: CheckAlertGateParams): Promise<AlertGateDecision>;
  rollbackDedup(schoolId: string, guardianUserId: string, dedupKey: string): Promise<void>;
}

/**
 * In-memory per-alert deduplicator and per-guardian rate limiter for deterministic tests.
 */
export class InMemoryAlertDedupAndRateLimiter implements AlertDedupAndRateLimiter {
  private readonly dedupExpiryByKey = new Map<string, number>();
  private readonly rateBuckets = new Map<string, { count: number; resetAtMs: number }>();

  public async checkAndClaim(params: CheckAlertGateParams): Promise<AlertGateDecision> {
    const nowMs = params.nowMs ?? Date.now();
    const fullDedupKey = `${params.schoolId}:${params.guardianUserId}:${params.dedupKey}`;

    const existingExp = this.dedupExpiryByKey.get(fullDedupKey);
    if (existingExp !== undefined && existingExp > nowMs) {
      return 'DUPLICATE';
    }

    const rlKey = `${params.schoolId}:${params.guardianUserId}`;
    const existingBucket = this.rateBuckets.get(rlKey);
    if (existingBucket && existingBucket.resetAtMs > nowMs) {
      if (existingBucket.count >= params.maxPerWindow) {
        return 'RATE_LIMITED';
      }
      existingBucket.count += 1;
    } else {
      this.rateBuckets.set(rlKey, {
        count: 1,
        resetAtMs: nowMs + params.windowSeconds * 1000,
      });
    }

    this.dedupExpiryByKey.set(fullDedupKey, nowMs + params.dedupTtlSeconds * 1000);
    return 'ALLOWED';
  }

  public async rollbackDedup(
    schoolId: string,
    guardianUserId: string,
    dedupKey: string,
  ): Promise<void> {
    this.dedupExpiryByKey.delete(`${schoolId}:${guardianUserId}:${dedupKey}`);
  }
}

/**
 * Production Redis-backed per-alert deduplication (`SET ... EX ... NX`) and
 * per-guardian rate-limit window enforcement.
 */
export class RedisAlertDedupAndRateLimiter implements AlertDedupAndRateLimiter {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, keyPrefix = 'safari:notif:') {
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  public async checkAndClaim(params: CheckAlertGateParams): Promise<AlertGateDecision> {
    const dedupRedisKey = `${this.keyPrefix}dedup:${params.schoolId}:${params.guardianUserId}:${params.dedupKey}`;
    const claimed = await this.redis.set(
      dedupRedisKey,
      '1',
      'EX',
      Math.max(1, params.dedupTtlSeconds),
      'NX',
    );

    if (claimed !== 'OK') {
      return 'DUPLICATE';
    }

    const rlRedisKey = `${this.keyPrefix}rl:${params.schoolId}:${params.guardianUserId}`;
    const count = await this.redis.incr(rlRedisKey);
    if (count === 1) {
      await this.redis.expire(rlRedisKey, Math.max(1, params.windowSeconds));
    }

    if (count > params.maxPerWindow) {
      // Release dedup claim so alert could be sent if explicitly retried after rate window
      await this.redis.del(dedupRedisKey).catch(() => undefined);
      return 'RATE_LIMITED';
    }

    return 'ALLOWED';
  }

  public async rollbackDedup(
    schoolId: string,
    guardianUserId: string,
    dedupKey: string,
  ): Promise<void> {
    const dedupRedisKey = `${this.keyPrefix}dedup:${schoolId}:${guardianUserId}:${dedupKey}`;
    await this.redis.del(dedupRedisKey).catch(() => undefined);
  }
}
