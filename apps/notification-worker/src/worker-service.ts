import type { AppLogger } from '@repo/logger';
import type { FailoverSweepSummary, NotificationDispatcher } from '@repo/notifications';
import type { RawStreamEntry, RedisStreamDriver } from '@repo/telemetry-pipeline';
import { NotificationStreamEventSchema } from '@repo/types';

export interface NotificationWorkerOptions {
  readonly streamDriver: RedisStreamDriver;
  readonly notificationStreamKey: string;
  readonly dlqStreamKey: string;
  readonly consumerGroup: string;
  readonly consumerName: string;
  readonly dispatcher: NotificationDispatcher;
  readonly batchSize?: number;
  readonly pelIdleMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly failoverSweepIntervalMs?: number;
  readonly logger: AppLogger;
}

export interface NotificationWorkerStepMetrics {
  readonly readCount: number;
  readonly processedOk: number;
  readonly movedToDlq: number;
  readonly failedTransient: number;
}

/**
 * Redis Streams consumer worker reading journey & boarding events from
 * `notifications:domain-events`, dispatching WebSocket + FCM/APNs Push alerts,
 * and sweeping unacknowledged pushes to trigger SMS fallback automatically.
 */
export class NotificationWorkerService {
  private readonly driver: RedisStreamDriver;
  private readonly streamKey: string;
  private readonly dlqStreamKey: string;
  private readonly consumerGroup: string;
  private readonly consumerName: string;
  public readonly dispatcher: NotificationDispatcher;
  private readonly batchSize: number;
  private readonly pelIdleMs: number;
  private readonly maxDeliveryAttempts: number;
  private readonly failoverSweepIntervalMs: number;
  private readonly logger: AppLogger;
  private running = false;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: NotificationWorkerOptions) {
    this.driver = options.streamDriver;
    this.streamKey = options.notificationStreamKey;
    this.dlqStreamKey = options.dlqStreamKey;
    this.consumerGroup = options.consumerGroup;
    this.consumerName = options.consumerName;
    this.dispatcher = options.dispatcher;
    this.batchSize = options.batchSize ?? 100;
    this.pelIdleMs = options.pelIdleMs ?? 30_000;
    this.maxDeliveryAttempts = options.maxDeliveryAttempts ?? 5;
    this.failoverSweepIntervalMs = options.failoverSweepIntervalMs ?? 2_000;
    this.logger = options.logger;
  }

  public async init(): Promise<void> {
    await this.driver.ensureConsumerGroup(this.streamKey, this.consumerGroup, '0');
  }

  private async processEntries(
    entries: readonly RawStreamEntry[],
    deliveryCounts?: ReadonlyMap<string, number>,
    now?: Date,
  ): Promise<NotificationWorkerStepMetrics> {
    let processedOk = 0;
    let movedToDlq = 0;
    let failedTransient = 0;
    const ackIds: string[] = [];

    for (const entry of entries) {
      const rawPayload = entry.fields['payload'];
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawPayload ?? '');
      } catch {
        await this.moveToDlq(entry, 'Invalid JSON in notification stream payload', 1);
        ackIds.push(entry.id);
        movedToDlq += 1;
        continue;
      }

      const validated = NotificationStreamEventSchema.safeParse(parsedJson);
      if (!validated.success) {
        await this.moveToDlq(entry, validated.error.message, 1);
        ackIds.push(entry.id);
        movedToDlq += 1;
        continue;
      }

      try {
        await this.dispatcher.dispatchEvent(validated.data, now);
        ackIds.push(entry.id);
        processedOk += 1;
      } catch (err) {
        const attempts = deliveryCounts?.get(entry.id) ?? 1;
        if (attempts >= this.maxDeliveryAttempts) {
          const reason = err instanceof Error ? err.message : String(err);
          await this.moveToDlq(entry, reason, attempts);
          ackIds.push(entry.id);
          movedToDlq += 1;
        } else {
          failedTransient += 1;
          this.logger.warn(
            { err, streamEntryId: entry.id, attempts },
            'Transient notification dispatch error; leaving in PEL for retry',
          );
        }
      }
    }

    if (ackIds.length > 0) {
      await this.driver.xack(this.streamKey, this.consumerGroup, ackIds);
    }

    return {
      readCount: entries.length,
      processedOk,
      movedToDlq,
      failedTransient,
    };
  }

  private async moveToDlq(
    entry: RawStreamEntry,
    reason: string,
    deliveryCount: number,
  ): Promise<void> {
    await this.driver.xaddBatch(this.dlqStreamKey, [
      {
        originalStreamKey: this.streamKey,
        originalStreamId: entry.id,
        consumerGroup: this.consumerGroup,
        consumerName: this.consumerName,
        deliveryCount: String(deliveryCount),
        failureReason: reason,
        failedAt: new Date().toISOString(),
        rawFields: JSON.stringify(entry.fields),
      },
    ]);
  }

  public async processOnce(now?: Date): Promise<NotificationWorkerStepMetrics> {
    const entries = await this.driver.xreadGroup({
      streamKey: this.streamKey,
      groupName: this.consumerGroup,
      consumerName: this.consumerName,
      count: this.batchSize,
      blockMs: 10,
    });
    if (entries.length === 0) {
      return { readCount: 0, processedOk: 0, movedToDlq: 0, failedTransient: 0 };
    }
    return this.processEntries(entries, undefined, now);
  }

  public async recoverPendingOnce(now?: Date): Promise<NotificationWorkerStepMetrics> {
    const pending = await this.driver.xpending(this.streamKey, this.consumerGroup, this.batchSize);
    const eligible = pending.filter((p) => p.idleMs >= this.pelIdleMs);
    if (eligible.length === 0) {
      return { readCount: 0, processedOk: 0, movedToDlq: 0, failedTransient: 0 };
    }

    const countMap = new Map<string, number>();
    for (const p of eligible) {
      countMap.set(p.id, p.deliveryCount + 1);
    }

    const claimed = await this.driver.xclaim({
      streamKey: this.streamKey,
      groupName: this.consumerGroup,
      consumerName: this.consumerName,
      minIdleMs: this.pelIdleMs,
      ids: eligible.map((p) => p.id),
    });

    return this.processEntries(claimed, countMap, now);
  }

  public async runFailoverSweep(now?: Date): Promise<FailoverSweepSummary> {
    return this.dispatcher.sweepUnacknowledgedPushes(now);
  }

  public async start(): Promise<void> {
    await this.init();
    this.running = true;

    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.runFailoverSweep().catch((err: unknown) => {
          this.logger.error({ err }, 'Error during unacknowledged push-to-SMS failover sweep');
        });
      }, this.failoverSweepIntervalMs);
      this.sweepTimer.unref();
    }

    void this.runLoop();
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const res = await this.processOnce();
        if (res.readCount === 0) {
          await new Promise<void>((r) => setTimeout(r, 50));
        }
      } catch (err) {
        this.logger.error({ err }, 'Error in notification worker stream poll loop');
        await new Promise<void>((r) => setTimeout(r, 250));
      }
    }
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
