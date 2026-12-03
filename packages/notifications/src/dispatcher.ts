import { randomUUID } from 'node:crypto';
import type { AppLogger } from '@repo/logger';
import {
  type DispatchableEventType,
  type NotificationPriority,
  type NotificationStreamEvent,
  NotificationStreamEventSchema,
} from '@repo/types';
import type { AlertDedupAndRateLimiter } from './dedup-rate-limiter.js';
import type { GuardianRecipientTarget, NotificationRepository } from './notification-repository.js';
import type { PushNotificationAdapter, SmsFallbackAdapter } from './providers.js';
import { evaluateQuietHours } from './quiet-hours.js';
import type { ScopedLiveTripWebSocketHub } from './ws-hub.js';

export interface NotificationDispatcherConfig {
  readonly pushAckTimeoutMs: number;
  readonly dedupTtlSeconds: number;
  readonly rateLimitMaxPerWindow: number;
  readonly rateLimitWindowSeconds: number;
  readonly smsSenderId: string;
}

export interface DispatchSummary {
  readonly websocketFramesSent: number;
  readonly pushesSent: number;
  readonly immediateSmsFallbacksSent: number;
  readonly suppressedQuietHours: number;
  readonly suppressedNoConsent: number;
  readonly suppressedRateLimited: number;
  readonly deduplicatedCount: number;
}

export interface FailoverSweepSummary {
  readonly escalatedCount: number;
  readonly smsSentCount: number;
  readonly suppressedCount: number;
}

const NOTIFIABLE_PARENT_EVENTS = new Set<DispatchableEventType>([
  'BUS_APPROACHING',
  'TRIP_DELAYED',
  'ROUTE_DEVIATED',
  'GPS_SIGNAL_LOST',
  'JOURNEY_COMPLETED',
  'STUDENT_BOARDED',
  'STUDENT_ALIGHTED',
  'STUDENT_NO_SHOW',
  'STUDENT_BOARDING_EXCEPTION',
]);

function isCriticalEvent(eventType: DispatchableEventType): boolean {
  return (
    eventType === 'ROUTE_DEVIATED' ||
    eventType === 'STUDENT_BOARDING_EXCEPTION' ||
    eventType === 'GPS_SIGNAL_LOST'
  );
}

function resolvePriority(eventType: DispatchableEventType): NotificationPriority {
  if (isCriticalEvent(eventType)) return 'urgent';
  if (
    eventType === 'STUDENT_BOARDED' ||
    eventType === 'STUDENT_ALIGHTED' ||
    eventType === 'BUS_APPROACHING'
  ) {
    return 'high';
  }
  return 'normal';
}

function formatParentAlertCopy(
  event: NotificationStreamEvent,
  target: GuardianRecipientTarget,
): { title: string; body: string } {
  const child = target.studentDisplayName;
  const stop = event.stopName ?? target.assignedStopName ?? 'assigned stop';

  switch (event.eventType) {
    case 'BUS_APPROACHING': {
      const etaText = event.etaMinutes !== undefined ? ` in ~${event.etaMinutes} min` : ' shortly';
      return {
        title: `Bus Approaching — ${child}`,
        body: `School bus is approaching ${stop}${etaText}.`,
      };
    }
    case 'STUDENT_BOARDED':
      return {
        title: `Boarded Safely — ${child}`,
        body: `${child} boarded the school bus at ${stop}.`,
      };
    case 'STUDENT_ALIGHTED':
      return {
        title: `Dropped Off Safely — ${child}`,
        body: `${child} alighted from the school bus at ${stop}.`,
      };
    case 'STUDENT_NO_SHOW':
      return {
        title: `No-Show Recorded — ${child}`,
        body: `${child} was marked as no-show at ${stop}.`,
      };
    case 'STUDENT_BOARDING_EXCEPTION':
      return {
        title: `Boarding Exception — ${child}`,
        body: `Attendant recorded a boarding exception for ${child} on active trip.`,
      };
    case 'TRIP_DELAYED': {
      const delay = event.delayMinutes !== undefined ? ` (~${event.delayMinutes} min)` : '';
      return {
        title: `Trip Delayed — ${child}`,
        body: `${child}'s school bus is experiencing a schedule delay${delay}.`,
      };
    }
    case 'ROUTE_DEVIATED':
      return {
        title: `Route Alert — ${child}`,
        body: `${child}'s school bus deviated from its planned corridor; school ops notified.`,
      };
    case 'GPS_SIGNAL_LOST':
      return {
        title: `Telemetry Delay — ${child}`,
        body: `Temporary GPS signal loss detected on ${child}'s bus; monitoring actively.`,
      };
    case 'JOURNEY_COMPLETED':
      return {
        title: `Trip Completed — ${child}`,
        body: `${child}'s school bus trip has arrived and completed.`,
      };
    default:
      return {
        title: `Trip Update — ${child}`,
        body: `Status update (${event.eventType}) for ${child}'s school trip.`,
      };
  }
}

/**
 * Event-driven notification dispatcher handling:
 * 1. Authenticated RBAC-scoped WebSocket broadcasts,
 * 2. FCM / APNs push delivery with ACK tracking,
 * 3. Automatic SMS fallback on immediate push failure OR unacknowledged push timeout,
 * 4. Strict live guardian consent checks, parent quiet hours, deduplication, and rate limiting.
 */
export class NotificationDispatcher {
  private readonly repository: NotificationRepository;
  private readonly pushAdapter: PushNotificationAdapter;
  private readonly smsAdapter: SmsFallbackAdapter;
  private readonly gate: AlertDedupAndRateLimiter;
  private readonly wsHub?: ScopedLiveTripWebSocketHub;
  private readonly config: NotificationDispatcherConfig;
  private readonly logger: AppLogger;

  constructor(options: {
    readonly repository: NotificationRepository;
    readonly pushAdapter: PushNotificationAdapter;
    readonly smsAdapter: SmsFallbackAdapter;
    readonly gate: AlertDedupAndRateLimiter;
    readonly wsHub?: ScopedLiveTripWebSocketHub;
    readonly config: NotificationDispatcherConfig;
    readonly logger: AppLogger;
  }) {
    this.repository = options.repository;
    this.pushAdapter = options.pushAdapter;
    this.smsAdapter = options.smsAdapter;
    this.gate = options.gate;
    this.wsHub = options.wsHub;
    this.config = options.config;
    this.logger = options.logger;
  }

  public async dispatchEvent(
    rawEvent: NotificationStreamEvent,
    now: Date = new Date(),
  ): Promise<DispatchSummary> {
    const event = NotificationStreamEventSchema.parse(rawEvent);
    const nowIso = now.toISOString();

    const websocketFramesSent = this.wsHub ? await this.wsHub.broadcastDomainEvent(event) : 0;

    if (!NOTIFIABLE_PARENT_EVENTS.has(event.eventType)) {
      return {
        websocketFramesSent,
        pushesSent: 0,
        immediateSmsFallbacksSent: 0,
        suppressedQuietHours: 0,
        suppressedNoConsent: 0,
        suppressedRateLimited: 0,
        deduplicatedCount: 0,
      };
    }

    const targets = await this.repository.listGuardianTargetsForTrip({
      schoolId: event.schoolId,
      tripId: event.tripId,
      ...(event.studentId ? { studentId: event.studentId } : {}),
    });

    let pushesSent = 0;
    let immediateSmsFallbacksSent = 0;
    let suppressedQuietHours = 0;
    let suppressedNoConsent = 0;
    let suppressedRateLimited = 0;
    let deduplicatedCount = 0;

    const critical = isCriticalEvent(event.eventType);
    const priority = resolvePriority(event.eventType);

    for (const target of targets) {
      const scopedDedupKey = `${event.idempotencyKey}:stu:${target.studentId}:g:${target.guardianUserId}`;

      // 1. Live Guardian Consent Verification
      if (target.consentStatus !== 'GRANTED') {
        suppressedNoConsent += 1;
        await this.repository.insertDeliveryRecord({
          id: randomUUID(),
          schoolId: event.schoolId,
          guardianUserId: target.guardianUserId,
          studentId: target.studentId,
          tripId: event.tripId,
          eventType: event.eventType,
          dedupKey: scopedDedupKey,
          channel: 'NONE',
          status: 'SUPPRESSED_NO_CONSENT',
          providerMessageId: null,
          failureReason: `Guardian consent status is ${target.consentStatus}`,
          pushSentAt: null,
          pushAckedAt: null,
          smsFallbackDueAt: null,
          smsSentAt: null,
          payload: { eventId: event.eventId },
        });
        continue;
      }

      // 2. Per-Alert Deduplication & Rate Limit Gate
      const gateDecision = await this.gate.checkAndClaim({
        schoolId: event.schoolId,
        guardianUserId: target.guardianUserId,
        dedupKey: scopedDedupKey,
        dedupTtlSeconds: this.config.dedupTtlSeconds,
        maxPerWindow: this.config.rateLimitMaxPerWindow,
        windowSeconds: this.config.rateLimitWindowSeconds,
        nowMs: now.getTime(),
      });

      if (gateDecision === 'DUPLICATE') {
        deduplicatedCount += 1;
        continue;
      }

      if (gateDecision === 'RATE_LIMITED') {
        suppressedRateLimited += 1;
        await this.repository.insertDeliveryRecord({
          id: randomUUID(),
          schoolId: event.schoolId,
          guardianUserId: target.guardianUserId,
          studentId: target.studentId,
          tripId: event.tripId,
          eventType: event.eventType,
          dedupKey: scopedDedupKey,
          channel: 'NONE',
          status: 'SUPPRESSED_RATE_LIMITED',
          providerMessageId: null,
          failureReason: 'Guardian per-window notification rate limit exceeded',
          pushSentAt: null,
          pushAckedAt: null,
          smsFallbackDueAt: null,
          smsSentAt: null,
          payload: { eventId: event.eventId },
        });
        continue;
      }

      // 3. Parent Quiet Hours Check
      const quietEval = evaluateQuietHours({
        now,
        enabled: target.preferences.quietHoursEnabled,
        quietHoursStart: target.preferences.quietHoursStart,
        quietHoursEnd: target.preferences.quietHoursEnd,
        timezone: target.preferences.timezone,
        isCriticalAlert: critical,
        criticalBypassQuietHours: target.preferences.criticalBypassQuietHours,
      });

      if (quietEval.suppressed) {
        suppressedQuietHours += 1;
        await this.repository.insertDeliveryRecord({
          id: randomUUID(),
          schoolId: event.schoolId,
          guardianUserId: target.guardianUserId,
          studentId: target.studentId,
          tripId: event.tripId,
          eventType: event.eventType,
          dedupKey: scopedDedupKey,
          channel: 'NONE',
          status: 'SUPPRESSED_QUIET_HOURS',
          providerMessageId: null,
          failureReason: `Quiet hours active at local time ${quietEval.localTimeFormatted}`,
          pushSentAt: null,
          pushAckedAt: null,
          smsFallbackDueAt: null,
          smsSentAt: null,
          payload: { eventId: event.eventId, localTime: quietEval.localTimeFormatted },
        });
        continue;
      }

      const copy = formatParentAlertCopy(event, target);
      const hasPushToken = Boolean(target.preferences.fcmToken || target.preferences.apnsToken);

      // 4. Attempt FCM / APNs Push first when enabled & token registered
      let pushSucceededAndAwaitingAck = false;

      if (target.preferences.pushEnabled && hasPushToken) {
        const platform = target.preferences.fcmToken ? 'fcm' : 'apns';
        const deviceToken =
          (platform === 'fcm' ? target.preferences.fcmToken : target.preferences.apnsToken) ?? '';
        const channel = platform === 'fcm' ? 'PUSH_FCM' : 'PUSH_APNS';
        const deliveryId = randomUUID();
        const dueIso = new Date(now.getTime() + this.config.pushAckTimeoutMs).toISOString();

        const pushOutcome = await this.pushAdapter.sendPush({
          deliveryId,
          schoolId: event.schoolId,
          guardianUserId: target.guardianUserId,
          platform,
          deviceToken,
          title: copy.title,
          body: copy.body,
          priority,
          data: {
            deliveryId,
            tripId: event.tripId,
            studentId: target.studentId,
            eventType: event.eventType,
          },
        });

        if (pushOutcome.ok) {
          pushesSent += 1;
          pushSucceededAndAwaitingAck = true;
          await this.repository.insertDeliveryRecord({
            id: deliveryId,
            schoolId: event.schoolId,
            guardianUserId: target.guardianUserId,
            studentId: target.studentId,
            tripId: event.tripId,
            eventType: event.eventType,
            dedupKey: scopedDedupKey,
            channel,
            status: 'PENDING_ACK',
            providerMessageId: pushOutcome.providerMessageId ?? null,
            failureReason: null,
            pushSentAt: nowIso,
            pushAckedAt: null,
            smsFallbackDueAt: dueIso,
            smsSentAt: null,
            payload: { title: copy.title, body: copy.body },
          });
        } else {
          await this.repository.insertDeliveryRecord({
            id: deliveryId,
            schoolId: event.schoolId,
            guardianUserId: target.guardianUserId,
            studentId: target.studentId,
            tripId: event.tripId,
            eventType: event.eventType,
            dedupKey: scopedDedupKey,
            channel,
            status: 'FAILED',
            providerMessageId: null,
            failureReason: pushOutcome.errorReason ?? 'Push provider rejected delivery',
            pushSentAt: nowIso,
            pushAckedAt: null,
            smsFallbackDueAt: null,
            smsSentAt: null,
            payload: { title: copy.title, body: copy.body },
          });
        }
      }

      // 5. Immediate SMS Fallback if push failed or push unavailable while SMS fallback enabled
      if (
        !pushSucceededAndAwaitingAck &&
        target.preferences.smsFallbackEnabled &&
        target.phoneE164
      ) {
        const smsSent = await this.dispatchSmsFallback({
          schoolId: event.schoolId,
          guardianUserId: target.guardianUserId,
          studentId: target.studentId,
          tripId: event.tripId,
          eventType: event.eventType,
          dedupKey: scopedDedupKey,
          phoneE164: target.phoneE164,
          message: `${copy.title}: ${copy.body}`,
          nowIso,
        });
        if (smsSent) {
          immediateSmsFallbacksSent += 1;
        }
      }
    }

    return {
      websocketFramesSent,
      pushesSent,
      immediateSmsFallbacksSent,
      suppressedQuietHours,
      suppressedNoConsent,
      suppressedRateLimited,
      deduplicatedCount,
    };
  }

  public async acknowledgePushDelivery(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly deliveryId: string;
    readonly ackedAt?: Date;
  }): Promise<boolean> {
    return this.repository.acknowledgePushDelivery({
      schoolId: params.schoolId,
      guardianUserId: params.guardianUserId,
      deliveryId: params.deliveryId,
      ackedAtIso: (params.ackedAt ?? new Date()).toISOString(),
    });
  }

  /**
   * Sweeps overdue unacknowledged push deliveries (`sms_fallback_due_at <= now`)
   * and triggers SMS fallback while re-verifying live consent and quiet hours.
   */
  public async sweepUnacknowledgedPushes(now: Date = new Date()): Promise<FailoverSweepSummary> {
    const nowIso = now.toISOString();
    const dueItems = await this.repository.claimDueUnacknowledgedPushes(nowIso);

    let smsSentCount = 0;
    let suppressedCount = 0;

    for (const { delivery, target } of dueItems) {
      if (
        !target ||
        target.consentStatus !== 'GRANTED' ||
        !target.preferences.smsFallbackEnabled ||
        !target.phoneE164
      ) {
        suppressedCount += 1;
        continue;
      }

      const critical = isCriticalEvent(delivery.eventType as DispatchableEventType);
      const quietEval = evaluateQuietHours({
        now,
        enabled: target.preferences.quietHoursEnabled,
        quietHoursStart: target.preferences.quietHoursStart,
        quietHoursEnd: target.preferences.quietHoursEnd,
        timezone: target.preferences.timezone,
        isCriticalAlert: critical,
        criticalBypassQuietHours: target.preferences.criticalBypassQuietHours,
      });

      if (quietEval.suppressed) {
        suppressedCount += 1;
        continue;
      }

      const title =
        typeof delivery.payload['title'] === 'string'
          ? delivery.payload['title']
          : 'Safari Bus Update';
      const body =
        typeof delivery.payload['body'] === 'string'
          ? delivery.payload['body']
          : `Trip alert (${delivery.eventType})`;

      const ok = await this.dispatchSmsFallback({
        schoolId: delivery.schoolId,
        guardianUserId: delivery.guardianUserId,
        studentId: delivery.studentId,
        tripId: delivery.tripId,
        eventType: delivery.eventType,
        dedupKey: delivery.dedupKey,
        phoneE164: target.phoneE164,
        message: `${title}: ${body}`,
        nowIso,
      });

      if (ok) {
        smsSentCount += 1;
      }
    }

    return {
      escalatedCount: dueItems.length,
      smsSentCount,
      suppressedCount,
    };
  }

  private async dispatchSmsFallback(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly studentId: string | null;
    readonly tripId: string | null;
    readonly eventType: string;
    readonly dedupKey: string;
    readonly phoneE164: string;
    readonly message: string;
    readonly nowIso: string;
  }): Promise<boolean> {
    const smsDeliveryId = randomUUID();
    const smsRes = await this.smsAdapter.sendSms({
      deliveryId: smsDeliveryId,
      schoolId: params.schoolId,
      guardianUserId: params.guardianUserId,
      phoneE164: params.phoneE164,
      message: params.message,
      senderId: this.config.smsSenderId,
      correlationKey: params.dedupKey,
    });

    const inserted = await this.repository.insertDeliveryRecord({
      id: smsDeliveryId,
      schoolId: params.schoolId,
      guardianUserId: params.guardianUserId,
      studentId: params.studentId,
      tripId: params.tripId,
      eventType: params.eventType,
      dedupKey: params.dedupKey,
      channel: 'SMS',
      status: smsRes.ok ? 'DELIVERED' : 'FAILED',
      providerMessageId: smsRes.providerMessageId ?? null,
      failureReason: smsRes.errorReason ?? null,
      pushSentAt: null,
      pushAckedAt: null,
      smsFallbackDueAt: null,
      smsSentAt: params.nowIso,
      payload: { message: params.message },
    });

    if (!smsRes.ok) {
      this.logger.warn(
        {
          schoolId: params.schoolId,
          eventType: params.eventType,
          reason: smsRes.errorReason,
        },
        'SMS fallback delivery failed',
      );
    }

    return smsRes.ok && inserted;
  }
}
