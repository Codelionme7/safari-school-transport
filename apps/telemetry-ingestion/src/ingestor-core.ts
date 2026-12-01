import type { AppLogger } from '@repo/logger';
import {
  BoundedIngestionBuffer,
  type BufferStats,
  type TelemetryDropReason,
  TelemetryPayloadNormalizer,
  type TelemetryStreamProducer,
  type TrackerRegistry,
  decryptTrackerFrame,
  yieldToEventLoop,
} from '@repo/telemetry-pipeline';
import type { NormalizedTelemetryRecord, TelemetryTransport } from '@repo/types';

export interface IngestionCoreOptions {
  readonly registry: TrackerRegistry;
  readonly producer: TelemetryStreamProducer;
  readonly normalizer?: TelemetryPayloadNormalizer;
  readonly encryptionKeyHex: string;
  readonly queueCapacity?: number;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  readonly maxFrameBytes?: number;
  readonly yieldEveryFrames?: number;
  readonly logger: AppLogger;
}

export type FrameIngestResult =
  | { readonly accepted: true; readonly messageId: string; readonly seq: number | null }
  | { readonly accepted: false; readonly code: string };

export interface IngestionMetricsSnapshot {
  readonly receivedFrames: number;
  readonly receivedMqtt: number;
  readonly receivedTcp: number;
  readonly decryptedFrames: number;
  readonly decryptionFailures: number;
  readonly authenticatedFrames: number;
  readonly rejectedAuth: number;
  readonly droppedMalformed: number;
  readonly droppedOutOfRange: number;
  readonly droppedDuplicate: number;
  readonly droppedOversized: number;
  readonly droppedBackpressure: number;
  readonly publishedToStream: number;
  readonly streamFlushErrors: number;
  readonly eventLoopYields: number;
  readonly backpressureActive: boolean;
  readonly buffer: BufferStats;
}

/**
 * Core edge telemetry ingestion pipeline handling decryption, normalization,
 * per-bus/per-school credential authentication, cooperative event-loop yielding,
 * and micro-batched Redis Streams publishing with backpressure.
 */
export class TelemetryIngestorCore {
  public readonly buffer: BoundedIngestionBuffer<NormalizedTelemetryRecord>;
  private readonly registry: TrackerRegistry;
  private readonly producer: TelemetryStreamProducer;
  private readonly normalizer: TelemetryPayloadNormalizer;
  private readonly encryptionKeyHex: string;
  private readonly maxFrameBytes: number;
  private readonly yieldEveryFrames: number;
  private readonly logger: AppLogger;

  private receivedFrames = 0;
  private receivedMqtt = 0;
  private receivedTcp = 0;
  private decryptedFrames = 0;
  private decryptionFailures = 0;
  private authenticatedFrames = 0;
  private rejectedAuth = 0;
  private droppedMalformed = 0;
  private droppedOutOfRange = 0;
  private droppedDuplicate = 0;
  private droppedOversized = 0;
  private droppedBackpressure = 0;
  private publishedToStream = 0;
  private streamFlushErrors = 0;
  private eventLoopYields = 0;
  private burstCounter = 0;

  constructor(options: IngestionCoreOptions) {
    this.registry = options.registry;
    this.producer = options.producer;
    this.normalizer = options.normalizer ?? new TelemetryPayloadNormalizer();
    this.encryptionKeyHex = options.encryptionKeyHex;
    this.maxFrameBytes = options.maxFrameBytes ?? 16_384;
    this.yieldEveryFrames = Math.max(8, options.yieldEveryFrames ?? 64);
    this.logger = options.logger;

    const capacity = options.queueCapacity ?? 8192;
    const highWaterMark = options.highWaterMark ?? Math.floor(capacity * 0.5);

    this.buffer = new BoundedIngestionBuffer<NormalizedTelemetryRecord>({
      capacity,
      highWaterMark,
      lowWaterMark: options.lowWaterMark,
      batchSize: options.batchSize ?? 100,
      flushIntervalMs: options.flushIntervalMs ?? 25,
      onFlushBatch: async (batch) => {
        const ids = await this.producer.publishBatch(batch);
        this.publishedToStream += ids.length;
      },
      onFlushError: (err, count) => {
        this.streamFlushErrors += count;
        this.logger.error(
          { err, batchCount: count },
          'Failed to publish telemetry batch to Redis Stream',
        );
      },
    });
  }

  public start(): void {
    this.buffer.start();
  }

  public async stop(): Promise<void> {
    await this.buffer.drainAndStop();
  }

  public isBackpressured(): boolean {
    return this.buffer.isBackpressured();
  }

  public getMetrics(): IngestionMetricsSnapshot {
    return {
      receivedFrames: this.receivedFrames,
      receivedMqtt: this.receivedMqtt,
      receivedTcp: this.receivedTcp,
      decryptedFrames: this.decryptedFrames,
      decryptionFailures: this.decryptionFailures,
      authenticatedFrames: this.authenticatedFrames,
      rejectedAuth: this.rejectedAuth,
      droppedMalformed: this.droppedMalformed,
      droppedOutOfRange: this.droppedOutOfRange,
      droppedDuplicate: this.droppedDuplicate,
      droppedOversized: this.droppedOversized,
      droppedBackpressure: this.droppedBackpressure,
      publishedToStream: this.publishedToStream,
      streamFlushErrors: this.streamFlushErrors,
      eventLoopYields: this.eventLoopYields,
      backpressureActive: this.buffer.isBackpressured(),
      buffer: this.buffer.getStats(),
    };
  }

  private recordDropReason(reason: TelemetryDropReason): void {
    switch (reason) {
      case 'OUT_OF_RANGE_COORDINATES':
      case 'NULL_ISLAND_COORDINATES':
      case 'INVALID_SPEED_OR_HEADING':
      case 'INVALID_BATTERY':
      case 'FUTURE_TIMESTAMP_SKEW':
        this.droppedOutOfRange += 1;
        break;
      case 'DUPLICATE_OR_REPLAY':
        this.droppedDuplicate += 1;
        break;
      default:
        this.droppedMalformed += 1;
        break;
    }
  }

  public async ingestRawFrame(
    rawPayload: Buffer | string,
    context: {
      transport: TelemetryTransport;
      expectedSchoolId?: string;
      expectedBusId?: string;
      sessionToken?: string;
    },
  ): Promise<FrameIngestResult> {
    this.receivedFrames += 1;
    if (context.transport === 'mqtt') {
      this.receivedMqtt += 1;
    } else {
      this.receivedTcp += 1;
    }

    // Cooperative event-loop yielding during intense burst arrival
    this.burstCounter += 1;
    if (this.burstCounter >= this.yieldEveryFrames) {
      this.burstCounter = 0;
      this.eventLoopYields += 1;
      await yieldToEventLoop();
    }

    const byteLength =
      typeof rawPayload === 'string'
        ? Buffer.byteLength(rawPayload, 'utf8')
        : rawPayload.byteLength;
    if (byteLength === 0 || byteLength > this.maxFrameBytes) {
      this.droppedOversized += 1;
      return { accepted: false, code: 'OVERSIZED_OR_EMPTY_FRAME' };
    }

    const rawText = typeof rawPayload === 'string' ? rawPayload : rawPayload.toString('utf8');
    let parsedRoot: unknown;
    try {
      parsedRoot = JSON.parse(rawText);
    } catch {
      this.droppedMalformed += 1;
      return { accepted: false, code: 'MALFORMED_JSON' };
    }

    if (parsedRoot === null || typeof parsedRoot !== 'object' || Array.isArray(parsedRoot)) {
      this.droppedMalformed += 1;
      return { accepted: false, code: 'NOT_OBJECT' };
    }

    let innerInput: string | Record<string, unknown> = parsedRoot as Record<string, unknown>;
    let envelopeScope: { schoolId?: string; busId?: string } = {};

    // Transparently unwrap AES-256-GCM encrypted tracker frames
    if ((parsedRoot as Record<string, unknown>)['encrypted'] === true) {
      const expectedCtx =
        context.expectedSchoolId && context.expectedBusId
          ? { schoolId: context.expectedSchoolId, busId: context.expectedBusId }
          : undefined;
      const decrypted = decryptTrackerFrame(parsedRoot, this.encryptionKeyHex, expectedCtx);
      if (!decrypted.ok) {
        this.decryptionFailures += 1;
        return { accepted: false, code: 'DECRYPTION_FAILED' };
      }
      this.decryptedFrames += 1;
      innerInput = decrypted.plaintext;
      envelopeScope = {
        ...(decrypted.envelope.schoolId ? { schoolId: decrypted.envelope.schoolId } : {}),
        ...(decrypted.envelope.busId ? { busId: decrypted.envelope.busId } : {}),
      };
    }

    const effectiveExpectedSchool = context.expectedSchoolId ?? envelopeScope.schoolId;
    const effectiveExpectedBus = context.expectedBusId ?? envelopeScope.busId;

    const normalized = this.normalizer.normalize(innerInput, {
      transport: context.transport,
      commitDedup: false,
      ...(effectiveExpectedSchool ? { expectedSchoolId: effectiveExpectedSchool } : {}),
      ...(effectiveExpectedBus ? { expectedBusId: effectiveExpectedBus } : {}),
    });

    if (!normalized.ok) {
      this.recordDropReason(normalized.reason);
      return { accepted: false, code: normalized.reason };
    }

    const { record, authToken, signature, hmacFields } = normalized;
    const effectiveToken = authToken ?? context.sessionToken;

    const authDecision = await this.registry.authenticate({
      schoolId: record.schoolId,
      busId: record.busId,
      deviceId: record.deviceId,
      ...(effectiveToken ? { token: effectiveToken } : {}),
      ...(signature ? { signature, hmacFields } : {}),
    });

    if (!authDecision.authenticated) {
      this.rejectedAuth += 1;
      return { accepted: false, code: authDecision.reason };
    }

    const replayGuard = this.normalizer.commitReplayGuard(record);
    if (!replayGuard.ok) {
      this.recordDropReason(replayGuard.reason);
      return { accepted: false, code: replayGuard.reason };
    }

    this.authenticatedFrames += 1;
    const enqueued = this.buffer.enqueue(record);
    if (!enqueued) {
      this.droppedBackpressure += 1;
      return { accepted: false, code: 'BACKPRESSURE_BUFFER_FULL' };
    }

    return {
      accepted: true,
      messageId: record.messageId,
      seq: record.seq,
    };
  }
}
