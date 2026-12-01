import { describe, expect, it } from 'vitest';
import {
  BoundedIngestionBuffer,
  InMemoryRedisStreamDriver,
  InMemoryTrackerRegistry,
  TelemetryPayloadNormalizer,
  TelemetryStreamConsumerWorker,
  TelemetryStreamProducer,
  computeFrameHmac,
  decryptTrackerFrame,
  deriveBatteryPctFromMillivolts,
  encryptTrackerFrame,
  hashTrackerToken,
  verifyTrackerToken,
} from '../src/index.js';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_B = '99999999-9999-4999-8999-999999999999';
const BUS_A = '22222222-2222-4222-8222-222222222222';
const DEVICE_A = '33333333-3333-4333-8333-333333333333';
const PEPPER = 'unit-test-pepper-16chars';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('@repo/telemetry-pipeline crypto & tracker credential verification', () => {
  it('verifies tracker tokens, HMAC frame signatures, and AES-256-GCM encrypted envelopes', async () => {
    const token = 'trk_live_bus_secret_token_001';
    const hash = hashTrackerToken(token, PEPPER);
    expect(verifyTrackerToken(token, hash, PEPPER)).toBe(true);
    expect(verifyTrackerToken('wrong_token', hash, PEPPER)).toBe(false);

    const registry = new InMemoryTrackerRegistry(PEPPER);
    registry.registerTracker({
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: DEVICE_A,
      rawToken: token,
      sharedSecret: 'device-hmac-secret-key',
    });

    // Valid token authentication
    const authOk = await registry.authenticate({
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: DEVICE_A,
      token,
    });
    expect(authOk.authenticated).toBe(true);

    // Cross-tenant spoofing attempt fails immediately
    const wrongSchool = await registry.authenticate({
      schoolId: SCHOOL_B,
      busId: BUS_A,
      deviceId: DEVICE_A,
      token,
    });
    expect(wrongSchool).toEqual({ authenticated: false, reason: 'TRACKER_NOT_REGISTERED' });

    // Mismatched device_id fails
    const wrongDevice = await registry.authenticate({
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: SCHOOL_B,
      token,
    });
    expect(wrongDevice).toEqual({ authenticated: false, reason: 'DEVICE_MISMATCH' });

    // HMAC signature authentication
    const hmacFields = {
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: DEVICE_A,
      idOrSeq: '101',
      deviceTs: '2026-02-01T07:00:00.000Z',
      lat: -1.2921,
      lng: 36.8219,
    };
    const sig = computeFrameHmac('device-hmac-secret-key', hmacFields);
    const hmacOk = await registry.authenticate({
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: DEVICE_A,
      signature: sig,
      hmacFields,
    });
    expect(hmacOk.authenticated).toBe(true);

    // AES-256-GCM frame encryption + AAD tamper detection
    const plaintext = JSON.stringify({ lat: -1.2921, lng: 36.8219, speed: 40 });
    const encrypted = encryptTrackerFrame(plaintext, ENC_KEY, {
      schoolId: SCHOOL_A,
      busId: BUS_A,
      deviceId: DEVICE_A,
    });
    const decrypted = decryptTrackerFrame(encrypted, ENC_KEY, {
      schoolId: SCHOOL_A,
      busId: BUS_A,
    });
    expect(decrypted.ok).toBe(true);
    if (decrypted.ok) {
      expect(decrypted.plaintext).toBe(plaintext);
    }

    // Wrong tenant AAD fails GCM authentication tag verification
    const tamperedAad = decryptTrackerFrame(encrypted, ENC_KEY, {
      schoolId: SCHOOL_B,
      busId: BUS_A,
    });
    expect(tamperedAad.ok).toBe(false);
  });
});

describe('@repo/telemetry-pipeline normalizer & coordinate validation', () => {
  const fixedNow = new Date('2026-02-01T08:00:00.000Z');

  it('normalizes compact tracker fields and drops malformed, out-of-range, Null-Island, and replayed frames', () => {
    const normalizer = new TelemetryPayloadNormalizer({
      maxSpeedCapKmh: 140,
      now: () => fixedNow,
    });

    const valid = normalizer.normalize(
      {
        device_id: DEVICE_A,
        lat: -1.2921456,
        lng: 36.8219123,
        speed: 44.678,
        heading: 360,
        ignition: 1,
        battery_mv: 13250,
        device_ts: Math.floor(fixedNow.getTime() / 1000) - 5,
        seq: 10,
        token: 'trk_abc',
      },
      {
        transport: 'mqtt',
        expectedSchoolId: SCHOOL_A,
        expectedBusId: BUS_A,
      },
    );

    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.record.lat).toBe(-1.292146);
      expect(valid.record.lng).toBe(36.821912);
      expect(valid.record.speedKmh).toBe(44.68);
      expect(valid.record.headingDeg).toBe(0);
      expect(valid.record.ignitionOn).toBe(true);
      expect(valid.record.batteryMv).toBe(13250);
      expect(valid.record.batteryPct).toBe(deriveBatteryPctFromMillivolts(13250));
      expect(valid.record.seq).toBe(10);
      expect(valid.authToken).toBe('trk_abc');
    }

    // Replaying seq <= 10 is dropped
    const replay = normalizer.normalize(
      {
        device_id: DEVICE_A,
        lat: -1.2921,
        lng: 36.8219,
        speed: 30,
        heading: 90,
        ignition: true,
        device_ts: fixedNow.toISOString(),
        seq: 10,
      },
      { transport: 'mqtt', expectedSchoolId: SCHOOL_A, expectedBusId: BUS_A },
    );
    expect(replay).toMatchObject({ ok: false, reason: 'DUPLICATE_OR_REPLAY' });

    // Out-of-range latitude dropped
    const badLat = normalizer.normalize(
      {
        device_id: DEVICE_A,
        lat: -94.2,
        lng: 36.82,
        speed: 20,
        heading: 45,
        ignition: true,
        device_ts: fixedNow.toISOString(),
        seq: 11,
      },
      { transport: 'tcp', expectedSchoolId: SCHOOL_A, expectedBusId: BUS_A },
    );
    expect(badLat).toMatchObject({ ok: false, reason: 'OUT_OF_RANGE_COORDINATES' });

    // Null-Island (0, 0) GPS glitch dropped
    const nullIsland = normalizer.normalize(
      {
        device_id: DEVICE_A,
        lat: 0,
        lng: 0,
        speed: 0,
        heading: 0,
        ignition: true,
        device_ts: fixedNow.toISOString(),
        seq: 12,
      },
      { transport: 'tcp', expectedSchoolId: SCHOOL_A, expectedBusId: BUS_A },
    );
    expect(nullIsland).toMatchObject({ ok: false, reason: 'NULL_ISLAND_COORDINATES' });

    // Malformed JSON dropped without throwing
    const badJson = normalizer.normalize('{corrupt-json', {
      transport: 'mqtt',
      expectedSchoolId: SCHOOL_A,
      expectedBusId: BUS_A,
    });
    expect(badJson).toMatchObject({ ok: false, reason: 'MALFORMED_JSON' });
  });
});

describe('@repo/telemetry-pipeline backpressure buffer & Redis Streams PEL/DLQ', () => {
  it('signals highWater/lowWater backpressure transitions and flushes micro-batches cleanly', async () => {
    const flushedBatches: number[][] = [];
    const flushGate: { release: (() => void) | null } = { release: null };

    const buffer = new BoundedIngestionBuffer<number>({
      capacity: 6,
      highWaterMark: 4,
      lowWaterMark: 2,
      batchSize: 3,
      flushIntervalMs: 50,
      maxConcurrentFlushes: 1,
      onFlushBatch: async (batch) => {
        if (flushGate.release === null) {
          await new Promise<void>((resolve) => {
            flushGate.release = resolve;
          });
        }
        flushedBatches.push([...batch]);
      },
    });

    let highEvents = 0;
    let lowEvents = 0;
    buffer.on('highWater', () => {
      highEvents += 1;
    });
    buffer.on('lowWater', () => {
      lowEvents += 1;
    });

    // Enqueue 8 items into capacity=6: items 1..6 fill the ring (hitting highWaterMark=4), items 7..8 overflow
    const accepted: boolean[] = [];
    for (let i = 1; i <= 8; i++) {
      accepted.push(buffer.enqueue(i));
    }
    expect(accepted).toEqual([true, true, true, true, true, true, false, false]);

    await new Promise((r) => setImmediate(r));
    expect(buffer.isBackpressured()).toBe(true);
    expect(highEvents).toBe(1);

    flushGate.release?.();
    await buffer.drainAndStop();

    expect(buffer.isBackpressured()).toBe(false);
    expect(lowEvents).toBe(1);
    expect(buffer.getStats().totalDroppedOverflow).toBe(2);
    expect(flushedBatches.flat()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('consumes via XREADGROUP + XACK, recovers idle PEL messages, and routes poison messages to DLQ', async () => {
    let clockMs = 1_700_000_000_000;
    const driver = new InMemoryRedisStreamDriver({ now: () => clockMs });
    const streamKey = 'safari:telemetry:normalized';
    const dlqKey = 'safari:telemetry:dlq';
    const groupName = 'telemetry-processors';

    const producer = new TelemetryStreamProducer({ driver, streamKey });
    const normalizer = new TelemetryPayloadNormalizer({
      now: () => new Date(clockMs),
    });

    const okNorm = normalizer.normalize(
      {
        school_id: SCHOOL_A,
        bus_id: BUS_A,
        device_id: DEVICE_A,
        lat: -1.28,
        lng: 36.82,
        speed: 35,
        heading: 120,
        ignition: true,
        battery_mv: 13600,
        device_ts: clockMs,
        seq: 1,
      },
      { transport: 'mqtt' },
    );
    const transientNorm = normalizer.normalize(
      {
        school_id: SCHOOL_A,
        bus_id: BUS_A,
        device_id: DEVICE_A,
        lat: -1.281,
        lng: 36.821,
        speed: 36,
        heading: 121,
        ignition: true,
        battery_mv: 13600,
        device_ts: clockMs,
        seq: 2,
      },
      { transport: 'mqtt' },
    );
    const poisonNorm = normalizer.normalize(
      {
        school_id: SCHOOL_A,
        bus_id: BUS_A,
        device_id: DEVICE_A,
        lat: -1.282,
        lng: 36.822,
        speed: 37,
        heading: 122,
        ignition: true,
        battery_mv: 13600,
        device_ts: clockMs,
        seq: 3,
      },
      { transport: 'mqtt' },
    );

    if (!okNorm.ok || !transientNorm.ok || !poisonNorm.ok) {
      throw new Error('Expected test frames to normalize');
    }

    await producer.publishBatch([okNorm.record, transientNorm.record, poisonNorm.record]);
    // Also inject one raw corrupt non-JSON entry directly into stream
    await driver.xaddBatch(streamKey, [{ payload: '{corrupt_poison_entry' }]);

    const deliveredSeqs: number[] = [];
    let transientAttempts = 0;

    const worker = new TelemetryStreamConsumerWorker({
      driver,
      streamKey,
      dlqStreamKey: dlqKey,
      groupName,
      consumerName: 'worker-a',
      pelIdleMs: 5_000,
      maxDeliveryAttempts: 3,
      onRecord: async (rec) => {
        if (rec.seq === 2) {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            throw new Error('Simulated transient DB timeout');
          }
        }
        if (rec.seq === 3) {
          throw new Error('Permanent poison business-rule failure');
        }
        if (rec.seq !== null) {
          deliveredSeqs.push(rec.seq);
        }
      },
    });

    // Poll #1: seq=1 succeeds & XACKs; seq=2 fails once (stays in PEL); seq=3 fails once (stays in PEL); corrupt entry goes straight to DLQ
    const firstPoll = await worker.pollOnce();
    expect(firstPoll).toEqual({
      processedOk: 1,
      failedTransient: 2,
      routedToDlq: 1,
      reclaimedFromPel: 0,
    });

    // Advance clock past pelIdleMs -> Recovery #1: seq=2 succeeds on retry #2! seq=3 fails attempt #2 (stays in PEL)
    clockMs += 6_000;
    const rec1 = await worker.recoverPendingOnce();
    expect(rec1).toEqual({
      processedOk: 1,
      failedTransient: 1,
      routedToDlq: 0,
      reclaimedFromPel: 2,
    });

    // Advance clock past pelIdleMs -> Recovery #2: seq=3 reaches attempt #3 (maxDeliveryAttempts=3) -> routed to DLQ & XACKed!
    clockMs += 6_000;
    const rec2 = await worker.recoverPendingOnce();
    expect(rec2).toEqual({
      processedOk: 0,
      failedTransient: 0,
      routedToDlq: 1,
      reclaimedFromPel: 1,
    });

    expect(deliveredSeqs).toEqual([1, 2]);
    const remainingPel = await driver.xpending(streamKey, groupName, 10);
    expect(remainingPel).toHaveLength(0);
    expect(await driver.xlen(dlqKey)).toBe(2);
  });
});
