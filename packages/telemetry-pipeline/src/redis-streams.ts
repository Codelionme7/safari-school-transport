import {
  type NormalizedTelemetryRecord,
  NormalizedTelemetryRecordSchema,
  type TelemetryDlqRecord,
  TelemetryDlqRecordSchema,
} from '@repo/types';
import type { AppLogger } from '@repo/logger';
import { Redis } from 'ioredis';

export interface RawStreamEntry {
  readonly id: string;
  readonly fields: Record<string, string>;
}

export interface PendingStreamEntryInfo {
  readonly id: string;
  readonly consumerName: string;
  readonly idleMs: number;
  readonly deliveryCount: number;
}

export interface RedisStreamDriver {
  ensureConsumerGroup(streamKey: string, groupName: string, startId?: string): Promise<void>;
  xaddBatch(
    streamKey: string,
    entries: readonly Record<string, string>[],
    maxLen?: number,
  ): Promise<string[]>;
  xreadGroup(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    count: number;
    blockMs?: number;
  }): Promise<RawStreamEntry[]>;
  xack(streamKey: string, groupName: string, ids: readonly string[]): Promise<number>;
  xpending(streamKey: string, groupName: string, count: number): Promise<PendingStreamEntryInfo[]>;
  xclaim(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    minIdleMs: number;
    ids: readonly string[];
  }): Promise<RawStreamEntry[]>;
  xrange(
    streamKey: string,
    startId: string,
    endId: string,
    count?: number,
  ): Promise<RawStreamEntry[]>;
  xlen(streamKey: string): Promise<number>;
}

function flatArrayToRecord(flat: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(flat)) {
    return out;
  }
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const k = flat[i];
    const v = flat[i + 1];
    if (k !== undefined && v !== undefined) {
      out[String(k)] = String(v);
    }
  }
  return out;
}

function parseEntryTuples(rawEntries: unknown): RawStreamEntry[] {
  if (!Array.isArray(rawEntries)) {
    return [];
  }
  const parsed: RawStreamEntry[] = [];
  for (const item of rawEntries) {
    if (Array.isArray(item) && item.length >= 2 && item[0] !== undefined && item[1] !== null) {
      parsed.push({
        id: String(item[0]),
        fields: flatArrayToRecord(item[1]),
      });
    }
  }
  return parsed;
}

/**
 * Production Redis Streams driver backed by `ioredis` with pipelined `XADD` batches.
 */
export class IoredisStreamDriver implements RedisStreamDriver {
  constructor(private readonly redis: Redis) {}

  public async ensureConsumerGroup(
    streamKey: string,
    groupName: string,
    startId = '0',
  ): Promise<void> {
    try {
      await this.redis.call('XGROUP', 'CREATE', streamKey, groupName, startId, 'MKSTREAM');
    } catch (err) {
      if (err instanceof Error && err.message.includes('BUSYGROUP')) {
        return;
      }
      throw err;
    }
  }

  public async xaddBatch(
    streamKey: string,
    entries: readonly Record<string, string>[],
    maxLen = 100_000,
  ): Promise<string[]> {
    if (entries.length === 0) {
      return [];
    }

    const pipeline = this.redis.pipeline();
    for (const fields of entries) {
      const flatArgs: string[] = [];
      for (const [k, v] of Object.entries(fields)) {
        flatArgs.push(k, v);
      }
      pipeline.call('XADD', streamKey, 'MAXLEN', '~', String(maxLen), '*', ...flatArgs);
    }

    const results = await pipeline.exec();
    if (!results) {
      throw new Error('Redis pipeline returned null result during XADD batch');
    }

    const ids: string[] = [];
    for (const [err, res] of results) {
      if (err) {
        throw err;
      }
      ids.push(String(res));
    }
    return ids;
  }

  public async xreadGroup(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    count: number;
    blockMs?: number;
  }): Promise<RawStreamEntry[]> {
    const args: string[] = [
      'GROUP',
      params.groupName,
      params.consumerName,
      'COUNT',
      String(params.count),
    ];
    if (params.blockMs !== undefined && params.blockMs > 0) {
      args.push('BLOCK', String(params.blockMs));
    }
    args.push('STREAMS', params.streamKey, '>');

    const raw = await this.redis.call('XREADGROUP', ...args);
    if (!Array.isArray(raw) || raw.length === 0) {
      return [];
    }

    const firstStream = raw[0];
    if (!Array.isArray(firstStream) || firstStream.length < 2) {
      return [];
    }
    return parseEntryTuples(firstStream[1]);
  }

  public async xack(streamKey: string, groupName: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    const raw = await this.redis.call('XACK', streamKey, groupName, ...ids);
    return Number(raw ?? 0);
  }

  public async xpending(
    streamKey: string,
    groupName: string,
    count: number,
  ): Promise<PendingStreamEntryInfo[]> {
    const raw = await this.redis.call('XPENDING', streamKey, groupName, '-', '+', String(count));
    if (!Array.isArray(raw)) {
      return [];
    }

    const out: PendingStreamEntryInfo[] = [];
    for (const row of raw) {
      if (Array.isArray(row) && row.length >= 4) {
        out.push({
          id: String(row[0]),
          consumerName: String(row[1]),
          idleMs: Number(row[2]),
          deliveryCount: Number(row[3]),
        });
      }
    }
    return out;
  }

  public async xclaim(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    minIdleMs: number;
    ids: readonly string[];
  }): Promise<RawStreamEntry[]> {
    if (params.ids.length === 0) {
      return [];
    }
    const raw = await this.redis.call(
      'XCLAIM',
      params.streamKey,
      params.groupName,
      params.consumerName,
      String(params.minIdleMs),
      ...params.ids,
    );
    return parseEntryTuples(raw);
  }

  public async xrange(
    streamKey: string,
    startId: string,
    endId: string,
    count?: number,
  ): Promise<RawStreamEntry[]> {
    const args: string[] = [streamKey, startId, endId];
    if (count !== undefined) {
      args.push('COUNT', String(count));
    }
    const raw = await this.redis.call('XRANGE', ...args);
    return parseEntryTuples(raw);
  }

  public async xlen(streamKey: string): Promise<number> {
    const raw = await this.redis.call('XLEN', streamKey);
    return Number(raw ?? 0);
  }
}

interface InMemoryPelEntry {
  consumerName: string;
  lastDeliveredAtMs: number;
  deliveryCount: number;
}

interface InMemoryConsumerGroupState {
  cursorIndex: number;
  pel: Map<string, InMemoryPelEntry>;
}

/**
 * Deterministic in-memory Redis Streams + Consumer Group + PEL implementation for fast unit tests.
 */
export class InMemoryRedisStreamDriver implements RedisStreamDriver {
  private readonly streams = new Map<string, RawStreamEntry[]>();
  private readonly groups = new Map<string, Map<string, InMemoryConsumerGroupState>>();
  private seqCounter = 0;
  private nowFn: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
  }

  public setClock(nowFn: () => number): void {
    this.nowFn = nowFn;
  }

  public async ensureConsumerGroup(
    streamKey: string,
    groupName: string,
    startId = '0',
  ): Promise<void> {
    if (!this.streams.has(streamKey)) {
      this.streams.set(streamKey, []);
    }
    let streamGroups = this.groups.get(streamKey);
    if (!streamGroups) {
      streamGroups = new Map();
      this.groups.set(streamKey, streamGroups);
    }
    if (!streamGroups.has(groupName)) {
      const existingLen = this.streams.get(streamKey)?.length ?? 0;
      streamGroups.set(groupName, {
        cursorIndex: startId === '$' ? existingLen : 0,
        pel: new Map(),
      });
    }
  }

  public async xaddBatch(
    streamKey: string,
    entries: readonly Record<string, string>[],
    maxLen = 100_000,
  ): Promise<string[]> {
    let list = this.streams.get(streamKey);
    if (!list) {
      list = [];
      this.streams.set(streamKey, list);
    }

    const nowMs = this.nowFn();
    const ids: string[] = [];
    for (const fields of entries) {
      this.seqCounter += 1;
      const id = `${nowMs}-${this.seqCounter}`;
      list.push({ id, fields: { ...fields } });
      ids.push(id);
    }

    if (list.length > maxLen) {
      const overflow = list.length - maxLen;
      list.splice(0, overflow);
      const streamGroups = this.groups.get(streamKey);
      if (streamGroups) {
        for (const group of streamGroups.values()) {
          group.cursorIndex = Math.max(0, group.cursorIndex - overflow);
        }
      }
    }

    return ids;
  }

  public async xreadGroup(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    count: number;
    blockMs?: number;
  }): Promise<RawStreamEntry[]> {
    const group = this.groups.get(params.streamKey)?.get(params.groupName);
    if (!group) {
      throw new Error(`NOGROUP No such consumer group ${params.groupName}`);
    }
    const list = this.streams.get(params.streamKey) ?? [];
    const slice = list.slice(group.cursorIndex, group.cursorIndex + params.count);
    group.cursorIndex += slice.length;

    const nowMs = this.nowFn();
    for (const entry of slice) {
      group.pel.set(entry.id, {
        consumerName: params.consumerName,
        lastDeliveredAtMs: nowMs,
        deliveryCount: 1,
      });
    }
    return slice;
  }

  public async xack(streamKey: string, groupName: string, ids: readonly string[]): Promise<number> {
    const group = this.groups.get(streamKey)?.get(groupName);
    if (!group) {
      return 0;
    }
    let acked = 0;
    for (const id of ids) {
      if (group.pel.delete(id)) {
        acked += 1;
      }
    }
    return acked;
  }

  public async xpending(
    streamKey: string,
    groupName: string,
    count: number,
  ): Promise<PendingStreamEntryInfo[]> {
    const group = this.groups.get(streamKey)?.get(groupName);
    if (!group) {
      return [];
    }
    const nowMs = this.nowFn();
    const out: PendingStreamEntryInfo[] = [];
    for (const [id, info] of group.pel.entries()) {
      out.push({
        id,
        consumerName: info.consumerName,
        idleMs: Math.max(0, nowMs - info.lastDeliveredAtMs),
        deliveryCount: info.deliveryCount,
      });
      if (out.length >= count) {
        break;
      }
    }
    return out;
  }

  public async xclaim(params: {
    streamKey: string;
    groupName: string;
    consumerName: string;
    minIdleMs: number;
    ids: readonly string[];
  }): Promise<RawStreamEntry[]> {
    const group = this.groups.get(params.streamKey)?.get(params.groupName);
    const list = this.streams.get(params.streamKey) ?? [];
    if (!group) {
      return [];
    }

    const byId = new Map(list.map((e) => [e.id, e]));
    const nowMs = this.nowFn();
    const claimed: RawStreamEntry[] = [];

    for (const id of params.ids) {
      const pelItem = group.pel.get(id);
      if (!pelItem) {
        continue;
      }
      const idle = nowMs - pelItem.lastDeliveredAtMs;
      if (idle < params.minIdleMs) {
        continue;
      }

      pelItem.consumerName = params.consumerName;
      pelItem.lastDeliveredAtMs = nowMs;
      pelItem.deliveryCount += 1;

      const entry = byId.get(id);
      if (entry) {
        claimed.push(entry);
      }
    }
    return claimed;
  }

  public async xrange(
    streamKey: string,
    startId: string,
    endId: string,
    count?: number,
  ): Promise<RawStreamEntry[]> {
    const list = this.streams.get(streamKey) ?? [];
    const filtered = list.filter((entry) => {
      const afterStart = startId === '-' || entry.id >= startId;
      const beforeEnd = endId === '+' || entry.id <= endId;
      return afterStart && beforeEnd;
    });
    return count !== undefined ? filtered.slice(0, count) : filtered;
  }

  public async xlen(streamKey: string): Promise<number> {
    return this.streams.get(streamKey)?.length ?? 0;
  }
}

export interface TelemetryStreamProducerOptions {
  readonly driver: RedisStreamDriver;
  readonly streamKey: string;
  readonly maxLen?: number;
}

/**
 * Publishes normalized telemetry batches to Redis Streams with indexed metadata fields.
 */
export class TelemetryStreamProducer {
  private readonly driver: RedisStreamDriver;
  public readonly streamKey: string;
  private readonly maxLen: number;

  constructor(options: TelemetryStreamProducerOptions) {
    this.driver = options.driver;
    this.streamKey = options.streamKey;
    this.maxLen = options.maxLen ?? 100_000;
  }

  public async publishBatch(records: readonly NormalizedTelemetryRecord[]): Promise<string[]> {
    if (records.length === 0) {
      return [];
    }

    const entries = records.map((rec) => ({
      messageId: rec.messageId,
      schoolId: rec.schoolId,
      busId: rec.busId,
      deviceId: rec.deviceId,
      transport: rec.transport,
      deviceTs: rec.deviceTs,
      payload: JSON.stringify(rec),
    }));

    return this.driver.xaddBatch(this.streamKey, entries, this.maxLen);
  }
}

export interface TelemetryConsumerMeta {
  readonly streamId: string;
  readonly deliveryCount: number;
  readonly reclaimed: boolean;
}

export interface TelemetryStreamConsumerOptions {
  readonly driver: RedisStreamDriver;
  readonly streamKey: string;
  readonly dlqStreamKey: string;
  readonly groupName: string;
  readonly consumerName: string;
  readonly batchSize?: number;
  readonly blockMs?: number;
  readonly pelIdleMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly dlqMaxLen?: number;
  readonly logger?: AppLogger;
  readonly onRecord: (
    record: NormalizedTelemetryRecord,
    meta: TelemetryConsumerMeta,
  ) => Promise<void>;
}

export interface ConsumerStepMetrics {
  readonly processedOk: number;
  readonly failedTransient: number;
  readonly routedToDlq: number;
  readonly reclaimedFromPel: number;
}

/**
 * Redis Streams consumer-group worker implementing `XREADGROUP` + `XACK`,
 * idle PEL recovery (`XPENDING` + `XCLAIM`), and poison-message dead-lettering (`DLQ`).
 */
export class TelemetryStreamConsumerWorker {
  private readonly driver: RedisStreamDriver;
  public readonly streamKey: string;
  public readonly dlqStreamKey: string;
  public readonly groupName: string;
  public readonly consumerName: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly pelIdleMs: number;
  private readonly maxDeliveryAttempts: number;
  private readonly dlqMaxLen: number;
  private readonly logger?: AppLogger;
  private readonly onRecord: (
    record: NormalizedTelemetryRecord,
    meta: TelemetryConsumerMeta,
  ) => Promise<void>;

  private groupInitialized = false;
  private running = false;

  constructor(options: TelemetryStreamConsumerOptions) {
    this.driver = options.driver;
    this.streamKey = options.streamKey;
    this.dlqStreamKey = options.dlqStreamKey;
    this.groupName = options.groupName;
    this.consumerName = options.consumerName;
    this.batchSize = options.batchSize ?? 100;
    this.blockMs = options.blockMs ?? 0;
    this.pelIdleMs = options.pelIdleMs ?? 30_000;
    this.maxDeliveryAttempts = options.maxDeliveryAttempts ?? 5;
    this.dlqMaxLen = options.dlqMaxLen ?? 50_000;
    this.logger = options.logger;
    this.onRecord = options.onRecord;
  }

  public async init(): Promise<void> {
    if (this.groupInitialized) {
      return;
    }
    await this.driver.ensureConsumerGroup(this.streamKey, this.groupName, '0');
    this.groupInitialized = true;
  }

  private async sendToDlqAndAck(
    entry: RawStreamEntry,
    deliveryCount: number,
    failureReason: string,
  ): Promise<void> {
    const dlqRecord: TelemetryDlqRecord = TelemetryDlqRecordSchema.parse({
      originalStreamKey: this.streamKey,
      originalStreamId: entry.id,
      consumerGroup: this.groupName,
      consumerName: this.consumerName,
      deliveryCount: Math.max(1, deliveryCount),
      failureReason: failureReason.slice(0, 1024),
      failedAt: new Date().toISOString(),
      rawFields: entry.fields,
    });

    await this.driver.xaddBatch(
      this.dlqStreamKey,
      [
        {
          originalStreamKey: dlqRecord.originalStreamKey,
          originalStreamId: dlqRecord.originalStreamId,
          consumerGroup: dlqRecord.consumerGroup,
          consumerName: dlqRecord.consumerName,
          deliveryCount: String(dlqRecord.deliveryCount),
          failureReason: dlqRecord.failureReason,
          failedAt: dlqRecord.failedAt,
          dlqPayload: JSON.stringify(dlqRecord),
        },
      ],
      this.dlqMaxLen,
    );

    await this.driver.xack(this.streamKey, this.groupName, [entry.id]);
    this.logger?.warn(
      {
        streamId: entry.id,
        deliveryCount,
        failureReason: dlqRecord.failureReason,
      },
      'Poison telemetry stream message routed to DLQ and acknowledged',
    );
  }

  private async processEntries(
    entries: readonly RawStreamEntry[],
    deliveryCountLookup: ReadonlyMap<string, number>,
    reclaimed: boolean,
  ): Promise<{ processedOk: number; failedTransient: number; routedToDlq: number }> {
    let processedOk = 0;
    let failedTransient = 0;
    let routedToDlq = 0;
    const ackBatch: string[] = [];

    for (const entry of entries) {
      const deliveryCount = deliveryCountLookup.get(entry.id) ?? 1;
      const rawJson = entry.fields['payload'];
      if (!rawJson) {
        await this.sendToDlqAndAck(entry, deliveryCount, 'Missing payload field in stream entry');
        routedToDlq += 1;
        continue;
      }

      let parsedObj: unknown;
      try {
        parsedObj = JSON.parse(rawJson);
      } catch {
        await this.sendToDlqAndAck(
          entry,
          deliveryCount,
          'Unparseable JSON payload in stream entry',
        );
        routedToDlq += 1;
        continue;
      }

      const validated = NormalizedTelemetryRecordSchema.safeParse(parsedObj);
      if (!validated.success) {
        await this.sendToDlqAndAck(
          entry,
          deliveryCount,
          `Schema validation failed: ${validated.error.issues[0]?.message ?? 'invalid schema'}`,
        );
        routedToDlq += 1;
        continue;
      }

      try {
        await this.onRecord(validated.data, {
          streamId: entry.id,
          deliveryCount,
          reclaimed,
        });
        ackBatch.push(entry.id);
        processedOk += 1;
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        if (deliveryCount >= this.maxDeliveryAttempts) {
          await this.sendToDlqAndAck(entry, deliveryCount, errMessage);
          routedToDlq += 1;
        } else {
          failedTransient += 1;
          this.logger?.warn(
            { streamId: entry.id, deliveryCount, err },
            'Transient stream handler error; leaving entry in PEL for recovery',
          );
        }
      }
    }

    if (ackBatch.length > 0) {
      await this.driver.xack(this.streamKey, this.groupName, ackBatch);
    }

    return { processedOk, failedTransient, routedToDlq };
  }

  /**
   * Reads and processes up to `batchSize` new entries via `XREADGROUP`.
   */
  public async pollOnce(): Promise<ConsumerStepMetrics> {
    await this.init();
    const entries = await this.driver.xreadGroup({
      streamKey: this.streamKey,
      groupName: this.groupName,
      consumerName: this.consumerName,
      count: this.batchSize,
      blockMs: this.blockMs,
    });

    if (entries.length === 0) {
      return { processedOk: 0, failedTransient: 0, routedToDlq: 0, reclaimedFromPel: 0 };
    }

    const counts = new Map<string, number>();
    for (const e of entries) {
      counts.set(e.id, 1);
    }

    const res = await this.processEntries(entries, counts, false);
    return { ...res, reclaimedFromPel: 0 };
  }

  /**
   * Scans idle PEL messages via `XPENDING`, dead-lettering poison entries that already
   * reached `maxDeliveryAttempts` and reclaiming eligible entries via `XCLAIM`.
   */
  public async recoverPendingOnce(): Promise<ConsumerStepMetrics> {
    await this.init();
    const pending = await this.driver.xpending(this.streamKey, this.groupName, this.batchSize);
    const idleEntries = pending.filter((p) => p.idleMs >= this.pelIdleMs);
    if (idleEntries.length === 0) {
      return { processedOk: 0, failedTransient: 0, routedToDlq: 0, reclaimedFromPel: 0 };
    }

    let routedToDlq = 0;
    const claimCandidateIds: string[] = [];
    const expectedNextCount = new Map<string, number>();

    for (const item of idleEntries) {
      if (item.deliveryCount >= this.maxDeliveryAttempts) {
        const rows = await this.driver.xrange(this.streamKey, item.id, item.id, 1);
        const existing = rows[0] ?? { id: item.id, fields: {} };
        await this.sendToDlqAndAck(
          existing,
          item.deliveryCount,
          `Exceeded maxDeliveryAttempts (${this.maxDeliveryAttempts}) in PEL`,
        );
        routedToDlq += 1;
      } else {
        claimCandidateIds.push(item.id);
        expectedNextCount.set(item.id, item.deliveryCount + 1);
      }
    }

    if (claimCandidateIds.length === 0) {
      return { processedOk: 0, failedTransient: 0, routedToDlq, reclaimedFromPel: 0 };
    }

    const claimed = await this.driver.xclaim({
      streamKey: this.streamKey,
      groupName: this.groupName,
      consumerName: this.consumerName,
      minIdleMs: this.pelIdleMs,
      ids: claimCandidateIds,
    });

    // Acknowledge any ghost PEL IDs that were trimmed out of the underlying stream by MAXLEN
    const claimedIdSet = new Set(claimed.map((c) => c.id));
    const trimmedGhostIds = claimCandidateIds.filter((id) => !claimedIdSet.has(id));
    if (trimmedGhostIds.length > 0) {
      await this.driver.xack(this.streamKey, this.groupName, trimmedGhostIds);
    }

    const res = await this.processEntries(claimed, expectedNextCount, true);
    return {
      processedOk: res.processedOk,
      failedTransient: res.failedTransient,
      routedToDlq: routedToDlq + res.routedToDlq,
      reclaimedFromPel: claimed.length,
    };
  }

  public async runLoop(
    options: { recoveryEveryTicks?: number; idlePauseMs?: number } = {},
  ): Promise<void> {
    await this.init();
    this.running = true;
    const recoveryEvery = Math.max(1, options.recoveryEveryTicks ?? 10);
    const idlePauseMs = Math.max(5, options.idlePauseMs ?? 25);
    let tick = 0;

    while (this.running) {
      tick += 1;
      const pollRes = await this.pollOnce();
      if (tick % recoveryEvery === 0) {
        await this.recoverPendingOnce();
      }
      if (pollRes.processedOk === 0 && pollRes.failedTransient === 0 && this.blockMs === 0) {
        await new Promise((r) => setTimeout(r, idlePauseMs));
      }
    }
  }

  public stop(): void {
    this.running = false;
  }
}

export interface ManagedRedisStreamConnection {
  readonly client: Redis;
  readonly driver: IoredisStreamDriver;
  ping(): Promise<string>;
  deleteKeys(...keys: string[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * Creates a managed `ioredis` connection and `IoredisStreamDriver` for services and integration tests.
 */
export function createRedisStreamConnection(options: {
  url: string;
  password: string;
  tlsEnabled?: boolean;
  connectTimeoutMs?: number;
}): ManagedRedisStreamConnection {
  const client = new Redis(options.url, {
    password: options.password,
    tls: options.tlsEnabled ? {} : undefined,
    connectTimeout: options.connectTimeoutMs ?? 3000,
    maxRetriesPerRequest: 2,
    lazyConnect: true,
  });

  return {
    client,
    driver: new IoredisStreamDriver(client),
    async ping(): Promise<string> {
      await client.connect();
      return client.ping();
    },
    async deleteKeys(...keys: string[]): Promise<void> {
      if (keys.length > 0) {
        await client.del(...keys);
      }
    },
    async close(): Promise<void> {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}
