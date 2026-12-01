import { connect as connectNet } from 'node:net';
import { Writable } from 'node:stream';
import { loadConfig } from '@repo/config';
import {
  type Pool,
  closeDatabasePool,
  createDatabasePool,
  runMigrations,
  withPlatformAdminContext,
  withTenantContext,
} from '@repo/db';
import { createLogger } from '@repo/logger';
import { TelemetryIngestionService, publishRawMqttFrames } from '@repo/telemetry-ingestion';
import {
  type ManagedRedisStreamConnection,
  PostgresTrackerRegistry,
  TelemetryStreamConsumerWorker,
  TelemetryStreamProducer,
  createRedisStreamConnection,
  encryptTrackerFrame,
  hashTrackerToken,
} from '@repo/telemetry-pipeline';
import {
  type NormalizedTelemetryRecord,
  TelemetryDlqRecordSchema,
  buildTelemetryTopic,
} from '@repo/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHOOL_E_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5';
const SCHOOL_F_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff6';
const BUS_E_ACTIVE_ID = '55555555-eeee-4555-8555-555555555501';
const DEVICE_E_ACTIVE_ID = '55555555-eeee-4555-8555-555555555502';
const BUS_E_MAINT_ID = '55555555-eeee-4555-8555-555555555503';
const DEVICE_E_MAINT_ID = '55555555-eeee-4555-8555-555555555504';

const TRACKER_TOKEN_ACTIVE = 'trk_e2e_live_bus_active_token_9001';
const TRACKER_TOKEN_MAINT = 'trk_e2e_live_bus_maint_token_9002';

let pool: Pool | null = null;
let redisConn: ManagedRedisStreamConnection | null = null;
let ingestionService: TelemetryIngestionService | null = null;
let tcpPort = 0;
let infraAvailable = false;

const runTag = Math.random().toString(16).slice(2, 10);
const streamKey = `safari:e2e:${runTag}:telemetry:normalized`;
const dlqStreamKey = `safari:e2e:${runTag}:telemetry:dlq`;
const pelTestStreamKey = `safari:e2e:${runTag}:telemetry:pel`;
const pelTestDlqKey = `safari:e2e:${runTag}:telemetry:pel-dlq`;
const consumerGroup = 'e2e-telemetry-processors';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'telemetry-e2e-integration', destination: sink });
}

function sendTcpLinesAndWaitReplies(port: number, lines: readonly string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const replies: string[] = [];
    let carry = '';
    const sock = connectNet({ host: '127.0.0.1', port }, () => {
      for (const l of lines) {
        sock.write(l + '\n');
      }
    });

    sock.on('data', (chunk: Buffer) => {
      carry += chunk.toString('utf8');
      let nl = carry.indexOf('\n');
      while (nl !== -1) {
        const line = carry.slice(0, nl).trim();
        carry = carry.slice(nl + 1);
        if (line) {
          replies.push(line);
        }
        nl = carry.indexOf('\n');
      }
      if (replies.length >= lines.length) {
        sock.end();
        resolve(replies);
      }
    });

    sock.on('error', reject);
  });
}

async function cleanStep4Data(targetPool: Pool): Promise<void> {
  const schools = [SCHOOL_E_ID, SCHOOL_F_ID];
  await targetPool.query('DELETE FROM telemetry_points WHERE school_id = ANY($1::uuid[])', [
    schools,
  ]);
  await targetPool.query('DELETE FROM buses WHERE school_id = ANY($1::uuid[])', [schools]);
}

describe('Step 4 MQTT + TCP Telemetry Ingestion & Redis Streams Pipeline Integration', () => {
  beforeAll(async () => {
    const config = loadConfig({ envFilePath: '.env.example' });
    const candidatePool = createDatabasePool(config.database, {
      applicationName: 'safari-step4-telemetry-integration',
    });
    const candidateRedis = createRedisStreamConnection({
      url: config.redis.url,
      password: config.redis.password,
      tlsEnabled: config.redis.tlsEnabled,
      connectTimeoutMs: 2500,
    });

    try {
      await candidatePool.query('SELECT 1');
      await candidateRedis.ping();
    } catch (err) {
      await closeDatabasePool(candidatePool).catch(() => undefined);
      await candidateRedis.close().catch(() => undefined);
      if (process.env['REQUIRE_DB_TESTS'] === 'true') {
        throw err;
      }
      infraAvailable = false;
      return;
    }

    pool = candidatePool;
    redisConn = candidateRedis;

    await runMigrations(pool);
    await cleanStep4Data(pool);

    await withPlatformAdminContext(pool, {}, async (client) => {
      await client.query(
        `INSERT INTO schools (id, name, slug, timezone, retention_days)
         VALUES
           ($1, 'Step 4 Emerald School', 'step4-emerald-school', 'Africa/Nairobi', 30),
           ($2, 'Step 4 Falcon School', 'step4-falcon-school', 'Africa/Nairobi', 30)
         ON CONFLICT (id) DO NOTHING`,
        [SCHOOL_E_ID, SCHOOL_F_ID],
      );
    });

    const activeTokenHash = hashTrackerToken(TRACKER_TOKEN_ACTIVE, config.security.apiKeyPepper);
    const maintTokenHash = hashTrackerToken(TRACKER_TOKEN_MAINT, config.security.apiKeyPepper);

    await withTenantContext(
      pool,
      { schoolId: SCHOOL_E_ID, role: 'SCHOOL_ADMIN' },
      async (client) => {
        await client.query(
          `INSERT INTO buses (id, school_id, registration_number, fleet_code, device_id, capacity, status, tracker_token_hash)
           VALUES
             ($1, $2, 'KCE-401A', 'EMERALD-1', $3, 42, 'ACTIVE', $4),
             ($5, $2, 'KCE-402B', 'EMERALD-2', $6, 42, 'MAINTENANCE', $7)`,
          [
            BUS_E_ACTIVE_ID,
            SCHOOL_E_ID,
            DEVICE_E_ACTIVE_ID,
            activeTokenHash,
            BUS_E_MAINT_ID,
            DEVICE_E_MAINT_ID,
            maintTokenHash,
          ],
        );
      },
    );

    const registry = new PostgresTrackerRegistry({
      pool,
      pepper: config.security.apiKeyPepper,
    });

    ingestionService = new TelemetryIngestionService({
      serviceName: 'safari-step4-e2e',
      serviceVersion: '0.1.0',
      encryptionKeyHex: config.security.encryptionKey,
      streamKey,
      consumerGroup,
      batchSize: 10,
      flushIntervalMs: 15,
      registry,
      streamDriver: redisConn.driver,
      logger: createSilentLogger(),
      tcp: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        sendAck: true,
      },
      mqtt: {
        enabled: true,
        brokerUrl: config.mqtt.brokerUrl,
        username: config.mqtt.username,
        password: config.mqtt.password,
        clientIdPrefix: `${config.mqtt.clientIdPrefix}-e2e`,
        topicPrefix: config.mqtt.topicPrefix,
        keepaliveSeconds: config.mqtt.keepaliveSeconds,
        reconnectPeriodMs: config.mqtt.reconnectPeriodMs,
      },
    });

    try {
      const endpoints = await ingestionService.start();
      tcpPort = endpoints.tcpPort ?? 0;
      infraAvailable = true;
    } catch (err) {
      await ingestionService.stop().catch(() => undefined);
      if (process.env['REQUIRE_DB_TESTS'] === 'true') {
        throw err;
      }
      infraAvailable = false;
    }
  });

  afterAll(async () => {
    if (ingestionService) {
      await ingestionService.stop();
      ingestionService = null;
    }
    if (redisConn) {
      await redisConn
        .deleteKeys(streamKey, dlqStreamKey, pelTestStreamKey, pelTestDlqKey)
        .catch(() => undefined);
      await redisConn.close();
      redisConn = null;
    }
    if (pool) {
      await cleanStep4Data(pool).catch(() => undefined);
      await closeDatabasePool(pool);
      pool = null;
    }
  });

  it('validates Postgres RLS tracker credentials over live MQTT + TCP, decrypts AES-256-GCM frames, drops bad coordinates, and streams to Redis 7.4', async (ctx) => {
    if (!infraAvailable || !redisConn || !ingestionService) {
      ctx.skip();
      return;
    }

    const config = loadConfig({ envFilePath: '.env.example' });
    const nowIso = new Date().toISOString();

    // 1. Publish over live Mosquitto MQTT: 1 valid AES-256-GCM encrypted frame + 1 bad token + 1 cross-tenant spoof
    const validMqttPlaintext = JSON.stringify({
      school_id: SCHOOL_E_ID,
      bus_id: BUS_E_ACTIVE_ID,
      device_id: DEVICE_E_ACTIVE_ID,
      token: TRACKER_TOKEN_ACTIVE,
      lat: -1.2921,
      lng: 36.8219,
      speed: 42.4,
      heading: 135,
      ignition: 1,
      battery_mv: 13800,
      device_ts: nowIso,
      seq: 1,
      synthetic: true,
    });
    const encryptedMqttEnvelope = encryptTrackerFrame(
      validMqttPlaintext,
      config.security.encryptionKey,
      {
        schoolId: SCHOOL_E_ID,
        busId: BUS_E_ACTIVE_ID,
        deviceId: DEVICE_E_ACTIVE_ID,
      },
    );

    const validTopic = buildTelemetryTopic(SCHOOL_E_ID, BUS_E_ACTIVE_ID, config.mqtt.topicPrefix);
    const spoofedSchoolTopic = buildTelemetryTopic(
      SCHOOL_F_ID,
      BUS_E_ACTIVE_ID,
      config.mqtt.topicPrefix,
    );

    await publishRawMqttFrames({
      brokerUrl: config.mqtt.brokerUrl,
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientIdPrefix: 'step4-e2e-pub',
      messages: [
        { topic: validTopic, payload: JSON.stringify(encryptedMqttEnvelope) },
        {
          topic: validTopic,
          payload: JSON.stringify({
            device_id: DEVICE_E_ACTIVE_ID,
            token: 'wrong_tracker_token',
            lat: -1.293,
            lng: 36.823,
            speed: 30,
            heading: 90,
            ignition: true,
            battery_mv: 13500,
            device_ts: nowIso,
            seq: 99,
          }),
        },
        {
          topic: spoofedSchoolTopic,
          payload: JSON.stringify({
            device_id: DEVICE_E_ACTIVE_ID,
            token: TRACKER_TOKEN_ACTIVE,
            lat: -1.294,
            lng: 36.824,
            speed: 30,
            heading: 90,
            ignition: true,
            battery_mv: 13500,
            device_ts: nowIso,
            seq: 100,
          }),
        },
      ],
    });

    // Wait briefly for Mosquitto QoS 1 broker delivery to MqttTelemetrySubscriber
    const waitDeadline = Date.now() + 2500;
    while (ingestionService.core.getMetrics().receivedMqtt < 3 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 2. Send over live TCP NDJSON socket: 1 valid frame + 1 out-of-range coordinate + 1 MAINTENANCE bus
    const tcpReplies = await sendTcpLinesAndWaitReplies(tcpPort, [
      JSON.stringify({
        school_id: SCHOOL_E_ID,
        bus_id: BUS_E_ACTIVE_ID,
        device_id: DEVICE_E_ACTIVE_ID,
        token: TRACKER_TOKEN_ACTIVE,
        lat: -1.2955,
        lng: 36.8255,
        speed: 39.1,
        heading: 210,
        ignition: true,
        battery_mv: 13920,
        device_ts: nowIso,
        seq: 2,
        synthetic: true,
      }),
      JSON.stringify({
        school_id: SCHOOL_E_ID,
        bus_id: BUS_E_ACTIVE_ID,
        device_id: DEVICE_E_ACTIVE_ID,
        token: TRACKER_TOKEN_ACTIVE,
        lat: -95.0,
        lng: 36.8255,
        speed: 35,
        heading: 180,
        ignition: true,
        device_ts: nowIso,
        seq: 3,
      }),
      JSON.stringify({
        school_id: SCHOOL_E_ID,
        bus_id: BUS_E_MAINT_ID,
        device_id: DEVICE_E_MAINT_ID,
        token: TRACKER_TOKEN_MAINT,
        lat: -1.296,
        lng: 36.826,
        speed: 20,
        heading: 45,
        ignition: true,
        device_ts: nowIso,
        seq: 1,
      }),
    ]);

    expect(JSON.parse(tcpReplies[0] ?? '{}')).toMatchObject({ ok: true, seq: 2 });
    expect(JSON.parse(tcpReplies[1] ?? '{}')).toMatchObject({
      ok: false,
      code: 'OUT_OF_RANGE_COORDINATES',
    });
    expect(JSON.parse(tcpReplies[2] ?? '{}')).toMatchObject({
      ok: false,
      code: 'BUS_INACTIVE',
    });

    await ingestionService.core.buffer.pump();

    // 3. Consume from live Redis 7.4 via XREADGROUP + XACK
    const consumed: NormalizedTelemetryRecord[] = [];
    const consumer = new TelemetryStreamConsumerWorker({
      driver: redisConn.driver,
      streamKey,
      dlqStreamKey,
      groupName: consumerGroup,
      consumerName: 'e2e-consumer-1',
      onRecord: async (rec) => {
        consumed.push(rec);
      },
    });

    const pollMetrics = await consumer.pollOnce();
    expect(pollMetrics.processedOk).toBe(2);
    expect(consumed.map((r) => ({ seq: r.seq, transport: r.transport }))).toEqual([
      { seq: 1, transport: 'mqtt' },
      { seq: 2, transport: 'tcp' },
    ]);
    expect(consumed[0]?.batteryMv).toBe(13800);
    expect(consumed[1]?.batteryMv).toBe(13920);

    // Confirm Redis PEL is completely empty after XACK
    const pendingAfterAck = await redisConn.driver.xpending(streamKey, consumerGroup, 10);
    expect(pendingAfterAck).toHaveLength(0);
  });

  it('recovers idle pending messages via XPENDING + XCLAIM and dead-letters poison messages on live Redis 7.4', async (ctx) => {
    if (!infraAvailable || !redisConn) {
      ctx.skip();
      return;
    }

    const producer = new TelemetryStreamProducer({
      driver: redisConn.driver,
      streamKey: pelTestStreamKey,
    });
    const nowIso = new Date().toISOString();

    await producer.publishBatch([
      {
        schemaVersion: '1.0',
        messageId: 'pel-transient-msg',
        seq: 10,
        schoolId: SCHOOL_E_ID,
        busId: BUS_E_ACTIVE_ID,
        deviceId: DEVICE_E_ACTIVE_ID,
        transport: 'tcp',
        lat: -1.291,
        lng: 36.821,
        speedKmh: 33,
        headingDeg: 90,
        ignitionOn: true,
        batteryMv: 13600,
        doorState: 'closed',
        panicButtonPressed: false,
        synthetic: true,
        deviceTs: nowIso,
        ingestedAt: nowIso,
      },
      {
        schemaVersion: '1.0',
        messageId: 'pel-poison-msg',
        seq: 11,
        schoolId: SCHOOL_E_ID,
        busId: BUS_E_ACTIVE_ID,
        deviceId: DEVICE_E_ACTIVE_ID,
        transport: 'tcp',
        lat: -1.292,
        lng: 36.822,
        speedKmh: 34,
        headingDeg: 95,
        ignitionOn: true,
        batteryMv: 13600,
        doorState: 'closed',
        panicButtonPressed: false,
        synthetic: true,
        deviceTs: nowIso,
        ingestedAt: nowIso,
      },
    ]);

    let transientTries = 0;
    const recoveredIds: string[] = [];

    const worker1 = new TelemetryStreamConsumerWorker({
      driver: redisConn.driver,
      streamKey: pelTestStreamKey,
      dlqStreamKey: pelTestDlqKey,
      groupName: consumerGroup,
      consumerName: 'crashed-worker',
      pelIdleMs: 100,
      maxDeliveryAttempts: 2,
      onRecord: async (rec) => {
        if (rec.messageId === 'pel-transient-msg') {
          transientTries += 1;
          if (transientTries === 1) {
            throw new Error('Transient downstream timeout');
          }
        }
        if (rec.messageId === 'pel-poison-msg') {
          throw new Error('Unrecoverable poison telemetry event');
        }
        recoveredIds.push(rec.messageId);
      },
    });

    // Attempt 1: both fail and remain in live Redis 7.4 PEL (deliveryCount = 1)
    const step1 = await worker1.pollOnce();
    expect(step1.failedTransient).toBe(2);
    expect(await redisConn.driver.xpending(pelTestStreamKey, consumerGroup, 10)).toHaveLength(2);

    // Wait > pelIdleMs (100ms), then worker2 reclaims via XCLAIM (deliveryCount becomes 2 == maxDeliveryAttempts)
    await new Promise((r) => setTimeout(r, 140));
    const worker2 = new TelemetryStreamConsumerWorker({
      driver: redisConn.driver,
      streamKey: pelTestStreamKey,
      dlqStreamKey: pelTestDlqKey,
      groupName: consumerGroup,
      consumerName: 'standby-worker',
      pelIdleMs: 100,
      maxDeliveryAttempts: 2,
      onRecord: async (rec) => {
        if (rec.messageId === 'pel-poison-msg') {
          throw new Error('Unrecoverable poison telemetry event');
        }
        recoveredIds.push(rec.messageId);
      },
    });

    const step2 = await worker2.recoverPendingOnce();
    expect(step2).toEqual({
      processedOk: 1,
      failedTransient: 0,
      routedToDlq: 1,
      reclaimedFromPel: 2,
    });
    expect(recoveredIds).toEqual(['pel-transient-msg']);

    // Verify PEL is empty and DLQ stream contains the validated poison message record
    expect(await redisConn.driver.xpending(pelTestStreamKey, consumerGroup, 10)).toHaveLength(0);
    const dlqEntries = await redisConn.driver.xrange(pelTestDlqKey, '-', '+', 10);
    expect(dlqEntries).toHaveLength(1);
    const dlqParsed = TelemetryDlqRecordSchema.parse(
      JSON.parse(dlqEntries[0]?.fields['dlqPayload'] ?? '{}'),
    );
    expect(dlqParsed.deliveryCount).toBe(2);
    expect(dlqParsed.failureReason).toContain('Unrecoverable poison telemetry event');
  });
});
