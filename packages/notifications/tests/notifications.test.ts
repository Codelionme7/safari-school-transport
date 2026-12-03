import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { createLogger } from '@repo/logger';
import type { EffectiveStudentBoardingStatus, NotificationStreamEvent } from '@repo/types';
import { describe, expect, it } from 'vitest';
import {
  InMemoryAlertDedupAndRateLimiter,
  InMemoryNotificationRepository,
  MockPushNotificationAdapter,
  MockSmsFallbackAdapter,
  NotificationDispatcher,
  evaluateQuietHours,
  resolveOfflineBoardingState,
} from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '22222222-2222-4222-8222-222222222222';
const ROUTE_ID = '33333333-3333-4333-8333-333333333333';
const BUS_ID = '44444444-4444-4444-8444-444444444444';
const GUARDIAN_CONSENTED = '55555555-5555-4555-8555-555555555501';
const GUARDIAN_UNCONSENTED = '55555555-5555-4555-8555-555555555502';
const STUDENT_1 = '66666666-6666-4666-8666-666666666601';
const STUDENT_2 = '66666666-6666-4666-8666-666666666602';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'notifications-unit-test', destination: sink });
}

describe('@repo/notifications deterministic offline boarding reconciliation', () => {
  it('converges to identical final state regardless of out-of-order arrival and clamps future clock skew', () => {
    const serverTs = '2026-02-15T07:40:00.000Z';
    const evBoard = {
      idempotencyKey: 'scan-board-0710',
      action: 'BOARDED' as const,
      deviceTs: '2026-02-15T07:10:00.000Z',
    };
    const evAlight = {
      idempotencyKey: 'scan-alight-0735',
      action: 'ALIGHTED' as const,
      deviceTs: '2026-02-15T07:35:00.000Z',
    };
    const events = [evBoard, evAlight];

    const runSequence = (seq: typeof events) => {
      const box: {
        status: EffectiveStudentBoardingStatus;
        lastTs: string | null;
        lastKey: string | null;
      } = {
        status: 'ASSIGNED',
        lastTs: null,
        lastKey: null,
      };
      const outcomes = [];
      for (const item of seq) {
        const res = resolveOfflineBoardingState({
          incomingIdempotencyKey: item.idempotencyKey,
          incomingAction: item.action,
          incomingDeviceTs: item.deviceTs,
          serverTs,
          currentStatus: box.status,
          currentLastDeviceTs: box.lastTs,
          currentLastIdempotencyKey: box.lastKey,
        });
        if (res.appliedToCurrentState) {
          box.status = res.effectiveStudentStatus;
          box.lastTs = res.effectiveDeviceTs;
          box.lastKey = item.idempotencyKey;
        }
        outcomes.push(res);
      }
      return { finalStatus: box.status, finalTs: box.lastTs, outcomes };
    };

    const inOrder = runSequence(events);
    const outOfOrder = runSequence([evAlight, evBoard]);

    expect(inOrder.finalStatus).toBe('ALIGHTED');
    expect(outOfOrder.finalStatus).toBe('ALIGHTED');
    expect(outOfOrder.finalTs).toBe('2026-02-15T07:35:00.000Z');
    // Second arrival in out-of-order batch (older BOARDED@07:10) is flagged superseded, never regressing ALIGHTED
    expect(outOfOrder.outcomes[1]?.appliedToCurrentState).toBe(false);
    expect(outOfOrder.outcomes[1]?.supersededByNewerEvent).toBe(true);

    // Future device clock skewed +2 hours ahead is clamped to serverTs
    const skewed = resolveOfflineBoardingState({
      incomingIdempotencyKey: 'scan-skewed',
      incomingAction: 'EXCEPTION',
      incomingDeviceTs: '2026-02-15T09:55:00.000Z',
      serverTs,
      currentStatus: 'ALIGHTED',
      currentLastDeviceTs: '2026-02-15T07:35:00.000Z',
      maxFutureSkewSeconds: 300,
    });
    expect(skewed.clockSkewClamped).toBe(true);
    expect(skewed.effectiveDeviceTs).toBe(serverTs);
    expect(skewed.effectiveStudentStatus).toBe('EXCEPTION');
  });
});

describe('@repo/notifications parent quiet hours evaluation', () => {
  it('suppresses alerts inside overnight quiet hours in guardian local timezone and honors critical bypass', () => {
    // Africa/Nairobi is UTC+3: 20:30 UTC = 23:30 EAT (inside 21:00 -> 06:00 quiet window)
    const lateNightEat = new Date('2026-02-15T20:30:00.000Z');
    const suppressedRes = evaluateQuietHours({
      now: lateNightEat,
      enabled: true,
      quietHoursStart: '21:00',
      quietHoursEnd: '06:00',
      timezone: 'Africa/Nairobi',
      isCriticalAlert: false,
      criticalBypassQuietHours: false,
    });
    expect(suppressedRes.suppressed).toBe(true);
    expect(suppressedRes.localTimeFormatted).toBe('23:30');

    // 02:15 UTC = 05:15 EAT (still inside overnight 21:00 -> 06:00 window)
    const earlyMorningEat = new Date('2026-02-16T02:15:00.000Z');
    expect(
      evaluateQuietHours({
        now: earlyMorningEat,
        enabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
      }).suppressed,
    ).toBe(true);

    // 04:15 UTC = 07:15 EAT (active morning school run -> allowed!)
    const schoolRunEat = new Date('2026-02-16T04:15:00.000Z');
    expect(
      evaluateQuietHours({
        now: schoolRunEat,
        enabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
      }).suppressed,
    ).toBe(false);

    // Critical safety alert bypasses quiet hours ONLY when criticalBypassQuietHours is enabled
    expect(
      evaluateQuietHours({
        now: lateNightEat,
        enabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        isCriticalAlert: true,
        criticalBypassQuietHours: true,
      }).suppressed,
    ).toBe(false);
  });
});

describe('@repo/notifications push-to-SMS failover, ACK cancellation, consent, dedup & rate limits', () => {
  function buildHarness(maxPerWindow = 5) {
    const repo = new InMemoryNotificationRepository();
    const pushAdapter = new MockPushNotificationAdapter();
    const smsAdapter = new MockSmsFallbackAdapter();
    const gate = new InMemoryAlertDedupAndRateLimiter();

    repo.seedGuardianTarget(TRIP_ID, {
      schoolId: SCHOOL_ID,
      guardianUserId: GUARDIAN_CONSENTED,
      phoneE164: '+254712345678',
      studentId: STUDENT_1,
      studentDisplayName: 'Amina Safe',
      consentStatus: 'GRANTED',
      assignedStopName: 'Westlands Stage',
      preferences: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        criticalBypassQuietHours: false,
        fcmToken: 'fcm-device-token-amina-parent-001',
        apnsToken: null,
      },
    });

    repo.seedGuardianTarget(TRIP_ID, {
      schoolId: SCHOOL_ID,
      guardianUserId: GUARDIAN_UNCONSENTED,
      phoneE164: '+254799000111',
      studentId: STUDENT_2,
      studentDisplayName: 'Pending Kid',
      consentStatus: 'PENDING',
      assignedStopName: 'Stage Two',
      preferences: {
        pushEnabled: true,
        smsFallbackEnabled: true,
        quietHoursEnabled: false,
        quietHoursStart: '21:00',
        quietHoursEnd: '06:00',
        timezone: 'Africa/Nairobi',
        criticalBypassQuietHours: false,
        fcmToken: 'fcm-device-token-pending-002',
        apnsToken: null,
      },
    });

    const dispatcher = new NotificationDispatcher({
      repository: repo,
      pushAdapter,
      smsAdapter,
      gate,
      config: {
        pushAckTimeoutMs: 10_000,
        dedupTtlSeconds: 3600,
        rateLimitMaxPerWindow: maxPerWindow,
        rateLimitWindowSeconds: 300,
        smsSenderId: 'SAFARIBUS',
      },
      logger: createSilentLogger(),
    });

    return { repo, pushAdapter, smsAdapter, dispatcher };
  }

  function makeApproachingEvent(keySuffix: string, isoTs: string): NotificationStreamEvent {
    return {
      eventId: randomUUID(),
      idempotencyKey: `trip:${TRIP_ID}:alert:${keySuffix}`,
      eventType: 'BUS_APPROACHING',
      schoolId: SCHOOL_ID,
      tripId: TRIP_ID,
      routeId: ROUTE_ID,
      busId: BUS_ID,
      stopName: 'Westlands Stage',
      etaMinutes: 4,
      occurredAt: isoTs,
      metadata: {},
    };
  }

  it('triggers SMS fallback when push is unacknowledged past timeout, and cancels SMS when ACKed in time', async () => {
    const { pushAdapter, smsAdapter, dispatcher } = buildHarness();
    const t0 = new Date('2026-02-16T04:20:00.000Z'); // 07:20 EAT (outside quiet hours)

    // 1. Dispatch alert 1 -> Push sent to consented guardian ONLY; unconsented guardian suppressed
    const res1 = await dispatcher.dispatchEvent(
      makeApproachingEvent('stop-1', t0.toISOString()),
      t0,
    );
    expect(res1.pushesSent).toBe(1);
    expect(res1.suppressedNoConsent).toBe(1);
    expect(smsAdapter.sentMessages).toHaveLength(0);

    // Sweep BEFORE 10s timeout (t0 + 5s) -> NO SMS sent yet
    const earlySweep = await dispatcher.sweepUnacknowledgedPushes(new Date(t0.getTime() + 5_000));
    expect(earlySweep.smsSentCount).toBe(0);

    // Sweep AFTER 10s timeout (t0 + 11s) -> Unacknowledged push escalates to SMS fallback!
    const dueSweep = await dispatcher.sweepUnacknowledgedPushes(new Date(t0.getTime() + 11_000));
    expect(dueSweep.escalatedCount).toBe(1);
    expect(dueSweep.smsSentCount).toBe(1);
    expect(smsAdapter.sentMessages).toHaveLength(1);
    expect(smsAdapter.sentMessages[0]?.phoneE164).toBe('+254712345678');
    expect(smsAdapter.sentMessages[0]?.message).toContain('Amina Safe');

    // Repeating sweep produces ZERO duplicate SMS messages
    const repeatSweep = await dispatcher.sweepUnacknowledgedPushes(new Date(t0.getTime() + 20_000));
    expect(repeatSweep.smsSentCount).toBe(0);

    // 2. Dispatch alert 2 -> Guardian ACKs push within 4s -> Sweep at +15s sends ZERO SMS!
    const t2 = new Date('2026-02-16T04:25:00.000Z');
    await dispatcher.dispatchEvent(makeApproachingEvent('stop-2', t2.toISOString()), t2);
    expect(pushAdapter.sentPushes).toHaveLength(2);
    const secondDeliveryId = pushAdapter.sentPushes[1]?.deliveryId ?? '';

    const acked = await dispatcher.acknowledgePushDelivery({
      schoolId: SCHOOL_ID,
      guardianUserId: GUARDIAN_CONSENTED,
      deliveryId: secondDeliveryId,
      ackedAt: new Date(t2.getTime() + 4_000),
    });
    expect(acked).toBe(true);

    const postAckSweep = await dispatcher.sweepUnacknowledgedPushes(
      new Date(t2.getTime() + 15_000),
    );
    expect(postAckSweep.smsSentCount).toBe(0);
    expect(smsAdapter.sentMessages).toHaveLength(1);
  });

  it('fails over to SMS immediately on push provider error, suppresses quiet hours, deduplicates, and rate-limits', async () => {
    const { pushAdapter, smsAdapter, dispatcher } = buildHarness(2);
    const morningEat = new Date('2026-02-16T04:30:00.000Z'); // 07:30 EAT

    // Inject FCM failure -> immediate SMS failover without waiting for timeout
    pushAdapter.setFailAll('FCM_UPSTREAM_503');
    const failRes = await dispatcher.dispatchEvent(
      makeApproachingEvent('fail-1', morningEat.toISOString()),
      morningEat,
    );
    expect(failRes.pushesSent).toBe(0);
    expect(failRes.immediateSmsFallbacksSent).toBe(1);
    expect(smsAdapter.sentMessages).toHaveLength(1);

    // Duplicate idempotencyKey is suppressed immediately
    const dupRes = await dispatcher.dispatchEvent(
      makeApproachingEvent('fail-1', morningEat.toISOString()),
      morningEat,
    );
    expect(dupRes.deduplicatedCount).toBe(1);
    expect(smsAdapter.sentMessages).toHaveLength(1);

    // Restore push; 2nd distinct alert in window allowed, 3rd distinct alert exceeds maxPerWindow=2 -> RATE_LIMITED!
    pushAdapter.setFailAll(null);
    const secondRes = await dispatcher.dispatchEvent(
      makeApproachingEvent('ok-2', morningEat.toISOString()),
      morningEat,
    );
    expect(secondRes.pushesSent).toBe(1);

    const thirdRateLimited = await dispatcher.dispatchEvent(
      makeApproachingEvent('rate-3', morningEat.toISOString()),
      morningEat,
    );
    expect(thirdRateLimited.suppressedRateLimited).toBe(1);

    // After rate-limit window expires (+10 min), test quiet hours at 23:00 EAT (20:00 UTC) -> SUPPRESSED_QUIET_HOURS
    const quietNightEat = new Date('2026-02-16T20:00:00.000Z');
    const quietRes = await dispatcher.dispatchEvent(
      makeApproachingEvent('night-4', quietNightEat.toISOString()),
      quietNightEat,
    );
    expect(quietRes.suppressedQuietHours).toBe(1);
    expect(quietRes.pushesSent).toBe(0);
    expect(quietRes.immediateSmsFallbacksSent).toBe(0);
  });
});
