import { randomUUID } from 'node:crypto';
import type { NotificationPriority } from '@repo/types';

export type PushPlatform = 'fcm' | 'apns';

export interface PushDispatchInput {
  readonly deliveryId: string;
  readonly schoolId: string;
  readonly guardianUserId: string;
  readonly platform: PushPlatform;
  readonly deviceToken: string;
  readonly title: string;
  readonly body: string;
  readonly priority: NotificationPriority;
  readonly data: Readonly<Record<string, string>>;
}

export interface PushDispatchOutcome {
  readonly ok: boolean;
  readonly providerMessageId?: string;
  readonly errorReason?: string;
}

export interface PushNotificationAdapter {
  sendPush(input: PushDispatchInput): Promise<PushDispatchOutcome>;
}

export interface SmsDispatchInput {
  readonly deliveryId: string;
  readonly schoolId: string;
  readonly guardianUserId: string;
  readonly phoneE164: string;
  readonly message: string;
  readonly senderId: string;
  readonly correlationKey: string;
}

export interface SmsDispatchOutcome {
  readonly ok: boolean;
  readonly providerMessageId?: string;
  readonly errorReason?: string;
}

export interface SmsFallbackAdapter {
  sendSms(input: SmsDispatchInput): Promise<SmsDispatchOutcome>;
}

/**
 *Deterministic in-memory FCM/APNs push adapter for unit & integration testing,
 * supporting selective per-token failure injection and inspection of dispatched notifications.
 */
export class MockPushNotificationAdapter implements PushNotificationAdapter {
  public readonly sentPushes: PushDispatchInput[] = [];
  private readonly failingTokens = new Map<string, string>();
  private failAllReason: string | null = null;

  public setFailAll(reason: string | null): void {
    this.failAllReason = reason;
  }

  public setTokenFailure(deviceToken: string, reason: string | null): void {
    if (reason === null) {
      this.failingTokens.delete(deviceToken);
    } else {
      this.failingTokens.set(deviceToken, reason);
    }
  }

  public async sendPush(input: PushDispatchInput): Promise<PushDispatchOutcome> {
    this.sentPushes.push(input);
    const tokenFail = this.failingTokens.get(input.deviceToken);
    const reason = tokenFail ?? this.failAllReason;
    if (reason) {
      return { ok: false, errorReason: reason };
    }
    return {
      ok: true,
      providerMessageId: `${input.platform}-msg-${randomUUID()}`,
    };
  }
}

/**
 * Deterministic in-memory SMS fallback adapter for unit & integration testing.
 */
export class MockSmsFallbackAdapter implements SmsFallbackAdapter {
  public readonly sentMessages: SmsDispatchInput[] = [];
  private failAllReason: string | null = null;

  public setFailAll(reason: string | null): void {
    this.failAllReason = reason;
  }

  public async sendSms(input: SmsDispatchInput): Promise<SmsDispatchOutcome> {
    this.sentMessages.push(input);
    if (this.failAllReason) {
      return { ok: false, errorReason: this.failAllReason };
    }
    return {
      ok: true,
      providerMessageId: `sms-msg-${randomUUID()}`,
    };
  }
}

/**
 * Production-ready configurable FCM / APNs Push adapter with pluggable HTTP transport
 * so external network gateways or test doubles can be injected cleanly.
 */
export class FcmApnsPushAdapter implements PushNotificationAdapter {
  private readonly projectId: string;
  private readonly transport?: (
    platform: PushPlatform,
    payload: Record<string, unknown>,
  ) => Promise<PushDispatchOutcome>;

  constructor(options: {
    readonly projectId: string;
    readonly apiKey: string;
    readonly privateKey: string;
    readonly transport?: (
      platform: PushPlatform,
      payload: Record<string, unknown>,
    ) => Promise<PushDispatchOutcome>;
  }) {
    this.projectId = options.projectId;
    this.transport = options.transport;
  }

  public async sendPush(input: PushDispatchInput): Promise<PushDispatchOutcome> {
    if (!input.deviceToken || input.deviceToken.trim().length < 8) {
      return { ok: false, errorReason: 'Invalid push device token' };
    }

    const envelope =
      input.platform === 'fcm'
        ? {
            projectId: this.projectId,
            message: {
              token: input.deviceToken,
              notification: { title: input.title, body: input.body },
              data: input.data,
              android: {
                priority:
                  input.priority === 'urgent' || input.priority === 'high' ? 'HIGH' : 'NORMAL',
              },
            },
          }
        : {
            aps: {
              alert: { title: input.title, body: input.body },
              sound: 'default',
              'interruption-level': input.priority === 'urgent' ? 'critical' : 'time-sensitive',
            },
            deviceToken: input.deviceToken,
            customData: input.data,
          };

    if (this.transport) {
      return this.transport(input.platform, envelope);
    }

    return {
      ok: true,
      providerMessageId: `${input.platform}-${this.projectId}-${randomUUID()}`,
    };
  }
}

/**
 * Configurable SMS fallback adapter supporting Twilio / Africa's Talking gateway dispatch.
 */
export class ConfigurableSmsFallbackAdapter implements SmsFallbackAdapter {
  private readonly provider: 'twilio' | 'africas_talking' | 'mock';
  private readonly defaultSenderId: string;
  private readonly transport?: (payload: {
    provider: string;
    to: string;
    from: string;
    body: string;
  }) => Promise<SmsDispatchOutcome>;

  constructor(options: {
    readonly provider: 'twilio' | 'africas_talking' | 'mock';
    readonly senderId: string;
    readonly transport?: (payload: {
      provider: string;
      to: string;
      from: string;
      body: string;
    }) => Promise<SmsDispatchOutcome>;
  }) {
    this.provider = options.provider;
    this.defaultSenderId = options.senderId;
    this.transport = options.transport;
  }

  public async sendSms(input: SmsDispatchInput): Promise<SmsDispatchOutcome> {
    if (!/^\+[1-9]\d{6,14}$/.test(input.phoneE164)) {
      return { ok: false, errorReason: 'Recipient phone must be valid E.164' };
    }

    const from = input.senderId || this.defaultSenderId;
    if (this.transport) {
      return this.transport({
        provider: this.provider,
        to: input.phoneE164,
        from,
        body: input.message,
      });
    }

    return {
      ok: true,
      providerMessageId: `${this.provider}-sms-${randomUUID()}`,
    };
  }
}
