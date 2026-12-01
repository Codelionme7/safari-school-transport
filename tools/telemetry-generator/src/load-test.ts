import { connect as connectNet, type Socket } from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { AppLogger } from '@repo/logger';
import { TelemetryIngestionService } from '@repo/telemetry-ingestion';
import {
  InMemoryRedisStreamDriver,
  InMemoryTrackerRegistry,
  IoredisStreamDriver,
  type RedisStreamDriver,
  TelemetryStreamConsumerWorker,
  encryptTrackerFrame,
} from '@repo/telemetry-pipeline';
import { buildTelemetryTopic, type NormalizedTelemetryRecord } from '@repo/types';
import { Redis } from 'ioredis';
import { connectAsync, type MqttClient } from 'mqtt';
import { createSeededRng, generateDeterministicUuid } from './generator.js';
import { SYNTHETIC_ROUTES } from './routes.js';

export interface LoadTestOptions {
  readonly busCount?: number;
  readonly schoolCount?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
  readonly durationMs?: number;
  readonly encryptRatio?: number;
  readonly seed?: number;
  readonly queueCapacity?: number;
  readonly highWaterMark?: number;
  readonly batchSize?: number;
  readonly selfContained?: boolean;
  readonly redisConfig?: {
    readonly url: string;
    readonly password: string;
    readonly tlsEnabled?: boolean;
    readonly keyPrefix?: string;
  };
  readonly mqttConfig?: {
    readonly brokerUrl: string;
    readonly username: string;
    readonly password: string;
    readonly clientIdPrefix: string;
    readonly topicPrefix: string;
  };
  readonly logger: AppLogger;
}

export interface LoadTestReport {
  readonly busCount: number;
  readonly schoolCount: number;
  readonly minIntervalMs: number;
  readonly maxIntervalMs: number;
  readonly durationMs: number;
  readonly mode: 'live' | 'self-contained';
  readonly framesSent: number;
  readonly framesSentTcp: number;
  readonly framesSentMqtt: number;
  readonly framesEncrypted: number;
  readonly framesPublishedToStream: number;
  readonly framesConsumedAndAcked: number;
  readonly droppedBackpressure: number;
  readonly highWaterTransitions: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly latencyP99Ms: number;
  readonly eventLoopP99Ms: number;
}

interface ProvisionedSimBus {
  readonly index: number;
  readonly schoolId: string;
  readonly busId: string;
  readonly deviceId: string;
  readonly token: string;
  readonly transport: 'tcp' | 'mqtt';
  readonly encrypted: boolean;
  seq: number;
  lat: number;
  lng: number;
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Math.round((sortedAsc[idx] ?? 0) * 100) / 100;
}

function openTcpTrackerClient(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connectNet({ host: '127.0.0.1', port }, () => {
      sock.setNoDelay(true);
      resolve(sock);
    });
    sock.once('error', reject);
    // Drain ACK replies so OS TCP receive window stays open
    sock.resume();
  });
}

function writeLineWithDrain(socket: Socket, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error('TCP tracker socket closed unexpectedly'));
      return;
    }
    const ok = socket.write(line + '\n', 'utf8');
    if (ok) {
      resolve();
    } else {
      socket.once('drain', resolve);
      socket.once('error', reject);
    }
  });
}

/**
 * Runs a multi-bus synthetic telemetry load test simulating dozens of hardwired GPS trackers
 * transmitting authenticated/encrypted frames every `minIntervalMs..maxIntervalMs` (default 5–10s)
 * through TCP + MQTT -> BoundedIngestionBuffer -> Redis Streams (`XREADGROUP` + `XACK`).
 */
export async function runMultiBusIngestionLoadTest(
  options: LoadTestOptions,
): Promise<LoadTestReport> {
  const busCount = options.busCount ?? 48;
  const schoolCount = Math.max(1, Math.min(busCount, options.schoolCount ?? 4));
  const minIntervalMs = Math.max(10, options.minIntervalMs ?? 5000);
  const maxIntervalMs = Math.max(minIntervalMs, options.maxIntervalMs ?? 10000);
  const durationMs = Math.max(50, options.durationMs ?? 16000);
  const encryptRatio = options.encryptRatio ?? 0.5;
  const selfContained = options.selfContained ?? !options.redisConfig;

  const pepper = 'load-test-tracker-pepper-16chars';
  const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const rng = createSeededRng(options.seed ?? 2026);

  const registry = new InMemoryTrackerRegistry(pepper);
  const schools = Array.from({ length: schoolCount }, () => generateDeterministicUuid(rng));

  const useMqtt = !selfContained && Boolean(options.mqttConfig);
  const buses: ProvisionedSimBus[] = Array.from({ length: busCount }, (_, idx) => {
    const schoolId = schools[idx % schools.length] ?? '00000000-0000-4000-8000-000000000001';
    const busId = generateDeterministicUuid(rng);
    const deviceId = generateDeterministicUuid(rng);
    const token = `trk_load_${idx}_${busId.slice(0, 8)}`;
    const baseRoute = SYNTHETIC_ROUTES[idx % SYNTHETIC_ROUTES.length];
    const wp = baseRoute?.waypoints[idx % (baseRoute.waypoints.length || 1)] ?? {
      lat: -1.2921,
      lng: 36.8219,
    };

    registry.registerTracker({
      schoolId,
      busId,
      deviceId,
      rawToken: token,
      status: 'ACTIVE',
    });

    return {
      index: idx,
      schoolId,
      busId,
      deviceId,
      token,
      transport: useMqtt && idx % 2 === 1 ? 'mqtt' : 'tcp',
      encrypted: rng() < encryptRatio,
      seq: 0,
      lat: wp.lat,
      lng: wp.lng,
    };
  });

  let redisClient: Redis | null = null;
  let streamDriver: RedisStreamDriver;
  const runRunId = Math.random().toString(16).slice(2, 10);
  const prefix = options.redisConfig?.keyPrefix ?? 'safari:';
  const streamKey = `${prefix}loadtest:${runRunId}:telemetry`;
  const dlqKey = `${prefix}loadtest:${runRunId}:dlq`;
  const groupName = 'loadtest-processors';

  if (!selfContained && options.redisConfig) {
    redisClient = new Redis(options.redisConfig.url, {
      password: options.redisConfig.password,
      tls: options.redisConfig.tlsEnabled ? {} : undefined,
      maxRetriesPerRequest: 3,
    });
    streamDriver = new IoredisStreamDriver(redisClient);
  } else {
    streamDriver = new InMemoryRedisStreamDriver();
  }

  const service = new TelemetryIngestionService({
    serviceName: 'safari-telemetry-loadtest',
    serviceVersion: '0.1.0',
    encryptionKeyHex: encKey,
    streamKey,
    consumerGroup: groupName,
    queueCapacity: options.queueCapacity ?? 4096,
    highWaterMark: options.highWaterMark ?? 2048,
    batchSize: options.batchSize ?? 64,
    flushIntervalMs: 20,
    registry,
    streamDriver,
    logger: options.logger,
    tcp: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      sendAck: false,
    },
    mqtt:
      useMqtt && options.mqttConfig
        ? {
            enabled: true,
            brokerUrl: options.mqttConfig.brokerUrl,
            username: options.mqttConfig.username,
            password: options.mqttConfig.password,
            clientIdPrefix: `${options.mqttConfig.clientIdPrefix}-lt`,
            topicPrefix: options.mqttConfig.topicPrefix,
            keepaliveSeconds: 30,
            reconnectPeriodMs: 2000,
          }
        : undefined,
  });

  const sentTimestampsMs = new Map<string, number>();
  const e2eLatenciesMs: number[] = [];
  let consumedCount = 0;

  const consumer = new TelemetryStreamConsumerWorker({
    driver: streamDriver,
    streamKey,
    dlqStreamKey: dlqKey,
    groupName,
    consumerName: 'loadtest-worker-1',
    batchSize: 128,
    onRecord: async (rec: NormalizedTelemetryRecord) => {
      consumedCount += 1;
      const sentAt = sentTimestampsMs.get(rec.messageId);
      if (sentAt !== undefined) {
        e2eLatenciesMs.push(Math.max(0, performance.now() - sentAt));
      }
    },
  });

  const loopHistogram = monitorEventLoopDelay({ resolution: 10 });
  loopHistogram.enable();

  let mqttPublisher: MqttClient | null = null;
  const tcpSockets = new Map<number, Socket>();

  let framesSent = 0;
  let framesSentTcp = 0;
  let framesSentMqtt = 0;
  let framesEncrypted = 0;

  try {
    const endpoints = await service.start();
    const tcpPort = endpoints.tcpPort ?? 0;

    if (useMqtt && options.mqttConfig) {
      mqttPublisher = await connectAsync(options.mqttConfig.brokerUrl, {
        clientId: `${options.mqttConfig.clientIdPrefix}-ltpub-${runRunId}`,
        username: options.mqttConfig.username,
        password: options.mqttConfig.password,
        clean: true,
      });
    }

    for (const bus of buses) {
      if (bus.transport === 'tcp') {
        const sock = await openTcpTrackerClient(tcpPort);
        tcpSockets.set(bus.index, sock);
      }
    }

    let consumerActive = true;
    const consumerPump = (async () => {
      while (consumerActive) {
        const step = await consumer.pollOnce();
        if (step.processedOk === 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
    })();

    const deadlineMs = Date.now() + durationMs;
    const topicPrefix = options.mqttConfig?.topicPrefix ?? 'safari/v1';

    const emitOnceForBus = async (bus: ProvisionedSimBus): Promise<void> => {
      bus.seq += 1;
      bus.lat = Math.round((bus.lat + (rng() - 0.5) * 0.0008) * 1e6) / 1e6;
      bus.lng = Math.round((bus.lng + (rng() - 0.5) * 0.0008) * 1e6) / 1e6;
      const messageId = `${bus.busId}:lt:${bus.seq}`;

      const rawFrame = JSON.stringify({
        message_id: messageId,
        school_id: bus.schoolId,
        bus_id: bus.busId,
        device_id: bus.deviceId,
        token: bus.token,
        lat: bus.lat,
        lng: bus.lng,
        speed: Math.round((25 + rng() * 35) * 10) / 10,
        heading: Math.round(rng() * 359),
        ignition: 1,
        battery_mv: Math.round(12800 + rng() * 1200),
        device_ts: Date.now(),
        seq: bus.seq,
        synthetic: true,
      });

      const wireString = bus.encrypted
        ? JSON.stringify(
            encryptTrackerFrame(rawFrame, encKey, {
              schoolId: bus.schoolId,
              busId: bus.busId,
              deviceId: bus.deviceId,
            }),
          )
        : rawFrame;

      sentTimestampsMs.set(messageId, performance.now());
      framesSent += 1;
      if (bus.encrypted) {
        framesEncrypted += 1;
      }

      if (bus.transport === 'mqtt' && mqttPublisher) {
        const topic = buildTelemetryTopic(bus.schoolId, bus.busId, topicPrefix);
        await mqttPublisher.publishAsync(topic, wireString, { qos: 1 });
        framesSentMqtt += 1;
      } else {
        const sock = tcpSockets.get(bus.index);
        if (sock) {
          await writeLineWithDrain(sock, wireString);
          framesSentTcp += 1;
        }
      }
    };

    // Run independent per-bus emission loops with staggered initial jitter + 5–10s intervals
    await Promise.all(
      buses.map(async (bus) => {
        const initialJitter = Math.floor(rng() * Math.min(500, minIntervalMs));
        if (initialJitter > 0 && Date.now() + initialJitter < deadlineMs) {
          await new Promise((r) => setTimeout(r, initialJitter));
        }

        while (Date.now() < deadlineMs) {
          await emitOnceForBus(bus);
          const nextDelay =
            minIntervalMs + Math.floor(rng() * Math.max(1, maxIntervalMs - minIntervalMs + 1));
          if (Date.now() + nextDelay >= deadlineMs) {
            break;
          }
          await new Promise((r) => setTimeout(r, nextDelay));
        }
      }),
    );

    // Allow final TCP/MQTT frames in kernel buffers to reach ingestion core, drain producer & consumer
    await new Promise((r) => setTimeout(r, 120));
    await service.core.buffer.pump();

    const drainDeadline = Date.now() + 2500;
    while (
      consumedCount < service.core.getMetrics().publishedToStream &&
      Date.now() < drainDeadline
    ) {
      await service.core.buffer.pump();
      await consumer.pollOnce();
      await new Promise((r) => setTimeout(r, 15));
    }

    consumerActive = false;
    await consumerPump;

    const finalMetrics = service.core.getMetrics();
    e2eLatenciesMs.sort((a, b) => a - b);
    loopHistogram.disable();

    const eventLoopP99Ms = Math.round((loopHistogram.percentile(99) / 1e6) * 100) / 100;

    return {
      busCount,
      schoolCount,
      minIntervalMs,
      maxIntervalMs,
      durationMs,
      mode: selfContained ? 'self-contained' : 'live',
      framesSent,
      framesSentTcp,
      framesSentMqtt,
      framesEncrypted,
      framesPublishedToStream: finalMetrics.publishedToStream,
      framesConsumedAndAcked: consumedCount,
      droppedBackpressure: finalMetrics.droppedBackpressure,
      highWaterTransitions: finalMetrics.buffer.highWaterTransitions,
      latencyP50Ms: percentile(e2eLatenciesMs, 50),
      latencyP95Ms: percentile(e2eLatenciesMs, 95),
      latencyP99Ms: percentile(e2eLatenciesMs, 99),
      eventLoopP99Ms,
    };
  } finally {
    loopHistogram.disable();
    for (const sock of tcpSockets.values()) {
      sock.destroy();
    }
    if (mqttPublisher) {
      await mqttPublisher.endAsync();
    }
    await service.stop();
    if (redisClient) {
      await redisClient.del(streamKey, dlqKey).catch(() => undefined);
      await redisClient.quit();
    }
  }
}
