import type { RedisStreamDriver } from '@repo/telemetry-pipeline';
import { type JourneyDomainEvent, JourneyDomainEventSchema } from '@repo/types';
import type { Redis } from 'ioredis';

export interface PublishDomainEventsResult {
  readonly publishedIds: readonly string[];
  readonly deduplicatedCount: number;
}

export interface DomainEventPublisher {
  publishEvents(events: readonly JourneyDomainEvent[]): Promise<PublishDomainEventsResult>;
}

function serializeDomainEventForStream(event: JourneyDomainEvent): Record<string, string> {
  const valid = JourneyDomainEventSchema.parse(event);
  return {
    eventId: valid.eventId,
    idempotencyKey: valid.idempotencyKey,
    eventType: valid.eventType,
    schoolId: valid.schoolId,
    tripId: valid.tripId,
    routeId: valid.routeId,
    busId: valid.busId,
    ...(valid.stopId ? { stopId: valid.stopId } : {}),
    previousState: valid.previousState,
    currentState: valid.currentState,
    occurredAt: valid.occurredAt,
    payload: JSON.stringify(valid),
  };
}

/**
 * Publishes domain events to a Redis Stream (`notifications:domain-events`) with
 * idempotency-key deduplication backed by Redis `SET ... NX EX` (or in-memory fallback).
 */
export class RedisStreamDomainEventPublisher implements DomainEventPublisher {
  private readonly driver: RedisStreamDriver;
  public readonly streamKey: string;
  private readonly maxLen: number;
  private readonly redisClient?: Redis;
  private readonly idempotencyPrefix: string;
  private readonly idempotencyTtlSeconds: number;
  private readonly localSeenKeys = new Set<string>();

  constructor(options: {
    readonly driver: RedisStreamDriver;
    readonly streamKey: string;
    readonly maxLen?: number;
    readonly redisClient?: Redis;
    readonly idempotencyPrefix?: string;
    readonly idempotencyTtlSeconds?: number;
  }) {
    this.driver = options.driver;
    this.streamKey = options.streamKey;
    this.maxLen = options.maxLen ?? 100_000;
    this.redisClient = options.redisClient;
    this.idempotencyPrefix = options.idempotencyPrefix ?? 'safari:idemp:jde:';
    this.idempotencyTtlSeconds = options.idempotencyTtlSeconds ?? 172_800;
  }

  private async claimIdempotencyKey(scopedKey: string): Promise<boolean> {
    if (this.localSeenKeys.has(scopedKey)) {
      return false;
    }

    if (this.redisClient) {
      const redisKey = `${this.idempotencyPrefix}${scopedKey}`;
      const setRes = await this.redisClient.set(
        redisKey,
        '1',
        'EX',
        this.idempotencyTtlSeconds,
        'NX',
      );
      if (setRes !== 'OK') {
        return false;
      }
    }

    if (this.localSeenKeys.size >= 50_000) {
      const oldest = this.localSeenKeys.values().next().value;
      if (oldest !== undefined) {
        this.localSeenKeys.delete(oldest);
      }
    }
    this.localSeenKeys.add(scopedKey);
    return true;
  }

  public async publishEvents(
    events: readonly JourneyDomainEvent[],
  ): Promise<PublishDomainEventsResult> {
    if (events.length === 0) {
      return { publishedIds: [], deduplicatedCount: 0 };
    }

    const toWrite: Array<Record<string, string>> = [];
    let deduplicatedCount = 0;

    for (const ev of events) {
      const scopedKey = `${ev.schoolId}:${ev.idempotencyKey}`;
      const claimed = await this.claimIdempotencyKey(scopedKey);
      if (!claimed) {
        deduplicatedCount += 1;
        continue;
      }
      toWrite.push(serializeDomainEventForStream(ev));
    }

    if (toWrite.length === 0) {
      return { publishedIds: [], deduplicatedCount };
    }

    const publishedIds = await this.driver.xaddBatch(this.streamKey, toWrite, this.maxLen);
    return { publishedIds, deduplicatedCount };
  }
}

/**
 * In-memory idempotent domain event sink for fast deterministic unit tests.
 */
export class InMemoryDomainEventPublisher implements DomainEventPublisher {
  public readonly publishedEvents: JourneyDomainEvent[] = [];
  private readonly seenScopedKeys = new Set<string>();

  public async publishEvents(
    events: readonly JourneyDomainEvent[],
  ): Promise<PublishDomainEventsResult> {
    const publishedIds: string[] = [];
    let deduplicatedCount = 0;

    for (const rawEv of events) {
      const ev = JourneyDomainEventSchema.parse(rawEv);
      const key = `${ev.schoolId}:${ev.idempotencyKey}`;
      if (this.seenScopedKeys.has(key)) {
        deduplicatedCount += 1;
        continue;
      }
      this.seenScopedKeys.add(key);
      this.publishedEvents.push(ev);
      publishedIds.push(ev.eventId);
    }

    return { publishedIds, deduplicatedCount };
  }
}
