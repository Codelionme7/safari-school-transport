import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { createLogger } from '@repo/logger';
import {
  InMemoryAlertDedupAndRateLimiter,
  InMemoryNotificationRepository,
  MockPushNotificationAdapter,
  MockSmsFallbackAdapter,
  NotificationDispatcher,
} from '@repo/notifications';
import { InMemoryRedisStreamDriver } from '@repo/telemetry-pipeline';
import type { NotificationStreamEvent } from '@repo/types';
import { describe, expect, it } from 'vitest';
import { NotificationWorkerService } from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '22222222-2222-4222-8222-222222222222';
const GUARDIAN_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'notification-worker-test', destination: sink });
}

describe('@repo/notification-worker Redis Streams consumer, DLQ & Push-to-SMS failover', () => {
  it('consumes notification stream events, routes poison payloads to DLQ, and triggers SMS failover on timeout', async () => {
    const driver = new InMemoryRedisStreamDriver();
    const streamKey = 'safari:notifications:domain-events';
    const dlqKey = 'safari:notifications:dlq';

    const repo = new InMemoryNotificationRepository();
    repo.seedGuardianTarget(TRIP_ID, {
      schoolId: SCHOOL_ID,
      guardianUserId: GUARDIAN_ID,
      phoneE164: '+254711222333',
      studentId: STUDENT_ID,
      studentDisplayName: 'Baraka Safe',
      consentStatus: 'GRANTED',
      assignedStopName: 'Kilimani Stage',
      preferences: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        criticalBypassQuietHours: false,
        fcmToken: null,
        apnsToken: 'apns-device-token-ios-baraka-001',
      },
    });

    const pushAdapter = new MockPushNotificationAdapter();
    const smsAdapter = new MockSmsFallbackAdapter();

    const dispatcher = new NotificationDispatcher({
      repository: repo,
      pushAdapter,
      smsAdapter,
      gate: new InMemoryAlertDedupAndRateLimiter(),
      config: {
        pushAckTimeoutMs: 5_000,
        dedupTtlSeconds: 3600,
        rateLimitMaxPerWindow: 10,
        rateLimitWindowSeconds: 300,
        smsSenderId: 'SAFARIBUS',
      },
      logger: createSilentLogger(),
    });

    const worker = new NotificationWorkerService({
      streamDriver: driver,
      notificationStreamKey: streamKey,
      dlqStreamKey: dlqKey,
      consumerGroup: 'notification-dispatchers',
      consumerName: 'notif-worker-1',
      dispatcher,
      logger: createSilentLogger(),
    });
    await worker.init();

    const validEvent: NotificationStreamEvent = {
      eventId: randomUUID(),
      idempotencyKey: `boarding:worker-test-1`,
      eventType: 'STUDENT_BOARDED',
      schoolId: SCHOOL_ID,
      tripId: TRIP_ID,
      studentId: STUDENT_ID,
      stopName: 'Kilimani Stage',
      boardingStatus: 'BOARDED',
      occurredAt: '2026-02-16T04:15:00.000Z', // 07:15 EAT
      metadata: {},
    };

    await driver.xaddBatch(streamKey, [
      { payload: JSON.stringify(validEvent) },
      { payload: '{malformed-json' },
    ]);

    const t0 = new Date('2026-02-16T04:15:01.000Z');
    const metrics = await worker.processOnce(t0);
    expect(metrics).toEqual({
      readCount: 2,
      processedOk: 1,
      movedToDlq: 1,
      failedTransient: 0,
    });
    expect(await driver.xlen(dlqKey)).toBe(1);

    // APNs push was dispatched first
    expect(pushAdapter.sentPushes).toHaveLength(1);
    expect(pushAdapter.sentPushes[0]?.platform).toBe('apns');
    expect(smsAdapter.sentMessages).toHaveLength(0);

    // Sweep after 6s timeout -> triggers SMS fallback!
    const sweep = await worker.runFailoverSweep(new Date(t0.getTime() + 6_000));
    expect(sweep.smsSentCount).toBe(1);
    expect(smsAdapter.sentMessages).toHaveLength(1);
    expect(smsAdapter.sentMessages[0]?.message).toContain('Baraka Safe');
  });
});
