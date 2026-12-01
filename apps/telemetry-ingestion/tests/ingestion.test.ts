import { get as httpGet } from 'node:http';
import { connect as connectNet, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import { createLogger } from '@repo/logger';
import {
  InMemoryRedisStreamDriver,
  InMemoryTrackerRegistry,
  TelemetryStreamConsumerWorker,
  encryptTrackerFrame,
} from '@repo/telemetry-pipeline';
import type { NormalizedTelemetryRecord } from '@repo/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TelemetryIngestionService } from '../src/index.js';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_B = '99999999-9999-4999-8999-999999999999';
const BUS_1 = '22222222-2222-4222-8222-222222222201';
const BUS_2 = '22222222-2222-4222-8222-222222222202';
const DEVICE_1 = '33333333-3333-4333-8333-333333333301';
const DEVICE_2 = '33333333-3333-4333-8333-333333333302';

const PEPPER = 'ingestion-test-pepper-16chars';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TOKEN_1 = 'trk_bus_1_valid_secret';
const TOKEN_2 = 'trk_bus_2_valid_secret';

function httpGetJson<T>(url: string): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    httpGet(url, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        data += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) as T });
      });
    }).on('error', reject);
  });
}

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'telemetry-ingestion-test', destination: sink });
}

function sendTcpLinesAndReadReplies(port: number, lines: readonly string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const replies: string[] = [];
    let carry = '';
    const socket: Socket = connectNet({ host: '127.0.0.1', port }, () => {
      for (const line of lines) {
        socket.write(line + '\n');
      }
    });

    socket.on('data', (chunk: Buffer) => {
      carry += chunk.toString('utf8');
      let idx = carry.indexOf('\n');
      while (idx !== -1) {
        const line = carry.slice(0, idx).trim();
        carry = carry.slice(idx + 1);
        if (line) {
          replies.push(line);
        }
        idx = carry.indexOf('\n');
      }
      if (replies.length >= lines.length) {
        socket.end();
        resolve(replies);
      }
    });

    socket.on('error', reject);
  });
}

describe('@repo/telemetry-ingestion TCP + Core + Diagnostics + Consumer Group', () => {
  let service: TelemetryIngestionService;
  let streamDriver: InMemoryRedisStreamDriver;
  let registry: InMemoryTrackerRegistry;
  let tcpPort: number;
  let httpPort: number;

  const streamKey = 'safari:telemetry:normalized';
  const dlqKey = 'safari:telemetry:dlq';
  const groupName = 'telemetry-processors';

  beforeEach(async () => {
    streamDriver = new InMemoryRedisStreamDriver();
    registry = new InMemoryTrackerRegistry(PEPPER);

    registry.registerTracker({
      schoolId: SCHOOL_A,
      busId: BUS_1,
      deviceId: DEVICE_1,
      rawToken: TOKEN_1,
      status: 'ACTIVE',
    });
    registry.registerTracker({
      schoolId: SCHOOL_A,
      busId: BUS_2,
      deviceId: DEVICE_2,
      rawToken: TOKEN_2,
      status: 'MAINTENANCE',
    });

    service = new TelemetryIngestionService({
      serviceName: 'telemetry-ingestion-test',
      serviceVersion: '0.1.0',
      encryptionKeyHex: ENC_KEY,
      streamKey,
      consumerGroup: groupName,
      queueCapacity: 512,
      highWaterMark: 256,
      batchSize: 10,
      flushIntervalMs: 15,
      registry,
      streamDriver,
      logger: createSilentLogger(),
      tcp: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        sendAck: true,
      },
      mqtt: {
        enabled: false,
        brokerUrl: 'mqtt://127.0.0.1:1883',
        username: 'u',
        password: 'p',
        clientIdPrefix: 'test',
        topicPrefix: 'safari/v1',
        keepaliveSeconds: 30,
        reconnectPeriodMs: 1000,
      },
      diagnostics: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
      },
    });

    const endpoints = await service.start();
    tcpPort = endpoints.tcpPort ?? 0;
    httpPort = endpoints.httpPort ?? 0;
  });

  afterEach(async () => {
    await service.stop();
  });

  it('ingests authenticated & AES-256-GCM encrypted TCP frames, rejects spoofed/inactive/malformed frames, and publishes to Redis Streams', async () => {
    const nowIso = new Date().toISOString();

    const encryptedInner = JSON.stringify({
      school_id: SCHOOL_A,
      bus_id: BUS_1,
      device_id: DEVICE_1,
      token: TOKEN_1,
      lat: -1.2925,
      lng: 36.8225,
      speed: 48.2,
      heading: 185,
      ignition: true,
      battery_mv: 13850,
      device_ts: nowIso,
      seq: 2,
    });
    const encryptedEnvelope = encryptTrackerFrame(encryptedInner, ENC_KEY, {
      schoolId: SCHOOL_A,
      busId: BUS_1,
      deviceId: DEVICE_1,
    });

    const lines = [
      // 1. Session HELLO handshake
      JSON.stringify({
        type: 'HELLO',
        school_id: SCHOOL_A,
        bus_id: BUS_1,
        token: TOKEN_1,
      }),
      // 2. Valid frame relying on session HELLO token
      JSON.stringify({
        device_id: DEVICE_1,
        lat: -1.2921,
        lng: 36.8219,
        speed: 41.5,
        heading: 90,
        ignition: 1,
        battery_mv: 13700,
        device_ts: nowIso,
        seq: 1,
      }),
      // 3. Valid AES-256-GCM encrypted frame
      JSON.stringify(encryptedEnvelope),
      // 4. Out-of-range coordinate dropped
      JSON.stringify({
        device_id: DEVICE_1,
        lat: 145.0,
        lng: 36.8219,
        speed: 30,
        heading: 90,
        ignition: 1,
        device_ts: nowIso,
        seq: 3,
      }),
      // 5. Cross-tenant scope mismatch rejected immediately
      JSON.stringify({
        school_id: SCHOOL_B,
        bus_id: BUS_1,
        device_id: DEVICE_1,
        lat: -1.29,
        lng: 36.82,
        speed: 30,
        heading: 90,
        ignition: 1,
        device_ts: nowIso,
        seq: 4,
      }),
    ];

    const replies = await sendTcpLinesAndReadReplies(tcpPort, lines);
    expect(replies).toHaveLength(5);
    expect(JSON.parse(replies[0] ?? '{}')).toMatchObject({ ok: true, type: 'HELLO_ACK' });
    expect(JSON.parse(replies[1] ?? '{}')).toMatchObject({ ok: true, seq: 1 });
    expect(JSON.parse(replies[2] ?? '{}')).toMatchObject({ ok: true, seq: 2 });
    expect(JSON.parse(replies[3] ?? '{}')).toMatchObject({
      ok: false,
      code: 'OUT_OF_RANGE_COORDINATES',
    });
    expect(JSON.parse(replies[4] ?? '{}')).toMatchObject({
      ok: false,
      code: 'SCOPE_MISMATCH',
    });

    // Direct MQTT-style call for MAINTENANCE bus is rejected with BUS_INACTIVE
    const inactiveRes = await service.core.ingestRawFrame(
      JSON.stringify({
        device_id: DEVICE_2,
        token: TOKEN_2,
        lat: -1.29,
        lng: 36.82,
        speed: 25,
        heading: 180,
        ignition: true,
        battery_mv: 12900,
        device_ts: nowIso,
        seq: 1,
      }),
      {
        transport: 'mqtt',
        expectedSchoolId: SCHOOL_A,
        expectedBusId: BUS_2,
      },
    );
    expect(inactiveRes).toEqual({ accepted: false, code: 'BUS_INACTIVE' });

    await service.core.buffer.pump();

    const consumed: NormalizedTelemetryRecord[] = [];
    const consumer = new TelemetryStreamConsumerWorker({
      driver: streamDriver,
      streamKey,
      dlqStreamKey: dlqKey,
      groupName,
      consumerName: 'test-consumer-1',
      onRecord: async (record) => {
        consumed.push(record);
      },
    });

    const stepMetrics = await consumer.pollOnce();
    expect(stepMetrics.processedOk).toBe(2);
    expect(consumed.map((c) => c.seq)).toEqual([1, 2]);
    expect(consumed[1]?.batteryMv).toBe(13850);

    // Verify HTTP /healthz and /metrics endpoints
    const healthRes = await httpGetJson<{ status: string }>(`http://127.0.0.1:${httpPort}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');

    const metricsRes = await httpGetJson<{
      publishedToStream: number;
      decryptedFrames: number;
      rejectedAuth: number;
      droppedOutOfRange: number;
    }>(`http://127.0.0.1:${httpPort}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.publishedToStream).toBe(2);
    expect(metricsRes.body.decryptedFrames).toBe(1);
    expect(metricsRes.body.rejectedAuth).toBe(1);
    expect(metricsRes.body.droppedOutOfRange).toBe(1);
  });

  it('absorbs bursts of 250 frames without blocking the event loop', async () => {
    const nowMs = Date.now();
    const promises = [];
    for (let seq = 100; seq < 350; seq++) {
      promises.push(
        service.core.ingestRawFrame(
          JSON.stringify({
            device_id: DEVICE_1,
            token: TOKEN_1,
            lat: -1.29 + (seq % 50) * 0.0001,
            lng: 36.82 + (seq % 50) * 0.0001,
            speed: 35,
            heading: 120,
            ignition: true,
            battery_mv: 13500,
            device_ts: nowMs,
            seq,
          }),
          {
            transport: 'mqtt',
            expectedSchoolId: SCHOOL_A,
            expectedBusId: BUS_1,
          },
        ),
      );
    }

    const results = await Promise.all(promises);
    expect(results.every((r) => r.accepted)).toBe(true);
    await service.core.buffer.pump();

    const metrics = service.core.getMetrics();
    expect(metrics.eventLoopYields).toBeGreaterThanOrEqual(3);
    expect(metrics.publishedToStream).toBe(250);
  });
});
