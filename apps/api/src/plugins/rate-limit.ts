import { RateLimitError } from '@repo/errors';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

export interface RateLimitResult {
  readonly count: number;
  readonly resetAtEpochSeconds: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitResult>;
}

interface BucketEntry {
  count: number;
  expiresAtMs: number;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, BucketEntry>();

  public async increment(key: string, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || existing.expiresAtMs <= now) {
      const expiresAtMs = now + windowMs;
      this.buckets.set(key, { count: 1, expiresAtMs });
      return {
        count: 1,
        resetAtEpochSeconds: Math.ceil(expiresAtMs / 1000),
      };
    }

    existing.count += 1;
    return {
      count: existing.count,
      resetAtEpochSeconds: Math.ceil(existing.expiresAtMs / 1000),
    };
  }
}

export class RedisRateLimitStore implements RateLimitStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'safari:rl:',
  ) {}

  public async increment(key: string, windowMs: number): Promise<RateLimitResult> {
    const fullKey = `${this.keyPrefix}${key}`;
    const count = await this.redis.incr(fullKey);
    let ttlMs = await this.redis.pttl(fullKey);
    if (count === 1 || ttlMs < 0) {
      await this.redis.pexpire(fullKey, windowMs);
      ttlMs = windowMs;
    }

    return {
      count,
      resetAtEpochSeconds: Math.ceil((Date.now() + Math.max(ttlMs, 0)) / 1000),
    };
  }
}

export interface RateLimitPolicy {
  readonly scope: string;
  readonly maxPerMinute: number;
  readonly windowMs?: number;
}

export function createRateLimitPreHandler(store: RateLimitStore, policy: RateLimitPolicy) {
  const windowMs = policy.windowMs ?? 60_000;

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const subject = request.actor?.sub ?? request.ip ?? 'unknown';
    const key = `${policy.scope}:${subject}`;
    const { count, resetAtEpochSeconds } = await store.increment(key, windowMs);
    const remaining = Math.max(0, policy.maxPerMinute - count);

    reply.header('x-ratelimit-limit', String(policy.maxPerMinute));
    reply.header('x-ratelimit-remaining', String(remaining));
    reply.header('x-ratelimit-reset', String(resetAtEpochSeconds));

    if (count > policy.maxPerMinute) {
      const retryAfterSeconds = Math.max(1, resetAtEpochSeconds - Math.floor(Date.now() / 1000));
      reply.header('retry-after', String(retryAfterSeconds));
      throw new RateLimitError('Rate limit exceeded; please retry later', retryAfterSeconds, {
        correlationId: request.id,
      });
    }
  };
}

export function registerGlobalRateLimit(
  app: FastifyInstance,
  store: RateLimitStore,
  maxPerMinute: number,
): void {
  const handler = createRateLimitPreHandler(store, {
    scope: 'global',
    maxPerMinute,
  });

  app.addHook('onRequest', async (request, reply) => {
    if (request.url === '/healthz') {
      return;
    }
    await handler(request, reply);
  });
}
