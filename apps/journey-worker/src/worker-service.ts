import { type JourneyEngineThresholds, JourneyStateMachine } from '@repo/journey-engine';
import type { AppLogger } from '@repo/logger';
import {
  type ConsumerStepMetrics,
  type RedisStreamDriver,
  TelemetryStreamConsumerWorker,
} from '@repo/telemetry-pipeline';
import type { NormalizedTelemetryRecord } from '@repo/types';
import type { DomainEventPublisher } from './event-publisher.js';
import type { JourneyRepository } from './journey-repository.js';

export interface JourneyWorkerOptions {
  readonly streamDriver: RedisStreamDriver;
  readonly telemetryStreamKey: string;
  readonly telemetryDlqStreamKey: string;
  readonly consumerGroup: string;
  readonly consumerName: string;
  readonly repository: JourneyRepository;
  readonly eventPublisher: DomainEventPublisher;
  readonly thresholds?: Partial<JourneyEngineThresholds>;
  readonly batchSize?: number;
  readonly pelIdleMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly watchdogIntervalMs?: number;
  readonly logger: AppLogger;
}

export interface WatchdogSweepSummary {
  readonly inspectedCount: number;
  readonly gpsLossTriggeredCount: number;
  readonly publishedEventCount: number;
}

/**
 * Worker service consuming normalized telemetry from Redis Streams (`XREADGROUP` + `XACK`),
 * evaluating PostGIS + Journey State Machine rules, running GPS signal-loss watchdogs,
 * and publishing idempotent domain events to the notification stream.
 */
export class JourneyWorkerService {
  public readonly stateMachine: JourneyStateMachine;
  public readonly streamWorker: TelemetryStreamConsumerWorker;
  private readonly repository: JourneyRepository;
  private readonly eventPublisher: DomainEventPublisher;
  private readonly gpsLossTimeoutSeconds: number;
  private readonly watchdogIntervalMs: number;
  private readonly logger: AppLogger;
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(options: JourneyWorkerOptions) {
    this.repository = options.repository;
    this.eventPublisher = options.eventPublisher;
    this.logger = options.logger;
    this.gpsLossTimeoutSeconds = options.thresholds?.gpsLossTimeoutSeconds ?? 90;
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? 10_000;

    this.stateMachine = new JourneyStateMachine(options.thresholds);
    this.streamWorker = new TelemetryStreamConsumerWorker({
      driver: options.streamDriver,
      streamKey: options.telemetryStreamKey,
      dlqStreamKey: options.telemetryDlqStreamKey,
      groupName: options.consumerGroup,
      consumerName: options.consumerName,
      batchSize: options.batchSize ?? 100,
      pelIdleMs: options.pelIdleMs ?? 30_000,
      maxDeliveryAttempts: options.maxDeliveryAttempts ?? 5,
      logger: options.logger,
      onRecord: async (record) => {
        await this.handleTelemetryRecord(record);
      },
    });
  }

  public async init(): Promise<void> {
    await this.repository.init();
    await this.streamWorker.init();
  }

  public async handleTelemetryRecord(record: NormalizedTelemetryRecord): Promise<void> {
    const active = await this.repository.loadJourneyForTelemetry(record, this.stateMachine);
    if (!active) {
      return;
    }

    const evalRes = this.stateMachine.evaluateTelemetry(
      active.snapshot,
      active.route,
      record,
      active.spatialMetrics,
    );

    if (evalRes.rejectedTransitions.length > 0) {
      for (const rejected of evalRes.rejectedTransitions) {
        this.logger.warn(
          {
            tripId: active.route.tripId,
            fromState: rejected.fromState,
            toState: rejected.toState,
          },
          'Rejected invalid journey state transition',
        );
      }
    }

    const freshEvents = await this.repository.saveJourneyEvaluation({
      snapshot: evalRes.snapshot,
      events: evalRes.events,
    });

    if (freshEvents.length > 0) {
      await this.eventPublisher.publishEvents(freshEvents);
    }
  }

  public async processOnce(): Promise<ConsumerStepMetrics> {
    return this.streamWorker.pollOnce();
  }

  public async recoverPendingOnce(): Promise<ConsumerStepMetrics> {
    return this.streamWorker.recoverPendingOnce();
  }

  /**
   * Scans active trips whose last valid telemetry frame is older than `gpsLossTimeoutSeconds`,
   * transitioning them to `EXCEPTION_GPS_LOSS` and emitting `GPS_SIGNAL_LOST` idempotently.
   */
  public async runWatchdogSweep(now: Date = new Date()): Promise<WatchdogSweepSummary> {
    const nowIso = now.toISOString();
    const cutoffIso = new Date(now.getTime() - this.gpsLossTimeoutSeconds * 1000).toISOString();
    const candidates = await this.repository.listWatchdogCandidateSnapshots(cutoffIso);

    let gpsLossTriggeredCount = 0;
    let publishedEventCount = 0;

    for (const snap of candidates) {
      const evalRes = this.stateMachine.evaluateGpsWatchdog(snap, nowIso);
      if (evalRes.events.length === 0) {
        continue;
      }

      gpsLossTriggeredCount += 1;
      const freshEvents = await this.repository.saveJourneyEvaluation({
        snapshot: evalRes.snapshot,
        events: evalRes.events,
      });

      if (freshEvents.length > 0) {
        const pubRes = await this.eventPublisher.publishEvents(freshEvents);
        publishedEventCount += pubRes.publishedIds.length;
      }
    }

    return {
      inspectedCount: candidates.length,
      gpsLossTriggeredCount,
      publishedEventCount,
    };
  }

  public async start(): Promise<void> {
    await this.init();
    if (!this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        void this.runWatchdogSweep().catch((err: unknown) => {
          this.logger.error({ err }, 'Error during GPS signal-loss watchdog sweep');
        });
      }, this.watchdogIntervalMs);
      this.watchdogTimer.unref();
    }
    void this.streamWorker.runLoop();
  }

  public async stop(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.streamWorker.stop();
  }
}
