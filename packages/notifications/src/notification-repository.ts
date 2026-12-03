import { randomUUID } from 'node:crypto';
import { type Pool, withPlatformAdminContext, withTenantContext } from '@repo/db';
import type { ConsentStatus, GuardianNotificationPreferences } from '@repo/types';
import type { LiveTripAccessResolver, ParentStudentLiveScope } from './ws-hub.js';

export type NotificationDeliveryChannel = 'PUSH_FCM' | 'PUSH_APNS' | 'SMS' | 'WEBSOCKET' | 'NONE';

export type NotificationDeliveryStatus =
  | 'PENDING_ACK'
  | 'ACKNOWLEDGED'
  | 'DELIVERED'
  | 'FAILED'
  | 'SUPPRESSED_QUIET_HOURS'
  | 'SUPPRESSED_NO_CONSENT'
  | 'SUPPRESSED_RATE_LIMITED'
  | 'ESCALATED_TO_SMS';

export interface GuardianRecipientTarget {
  readonly schoolId: string;
  readonly guardianUserId: string;
  readonly phoneE164: string | null;
  readonly studentId: string;
  readonly studentDisplayName: string;
  readonly consentStatus: ConsentStatus;
  readonly assignedStopName: string | null;
  readonly preferences: {
    readonly pushEnabled: boolean;
    readonly smsFallbackEnabled: boolean;
    readonly quietHoursEnabled: boolean;
    readonly quietHoursStart: string;
    readonly quietHoursEnd: string;
    readonly timezone: string;
    readonly criticalBypassQuietHours: boolean;
    readonly fcmToken: string | null;
    readonly apnsToken: string | null;
  };
}

export interface StoredNotificationDelivery {
  readonly id: string;
  readonly schoolId: string;
  readonly guardianUserId: string;
  readonly studentId: string | null;
  readonly tripId: string | null;
  readonly eventType: string;
  readonly dedupKey: string;
  readonly channel: NotificationDeliveryChannel;
  readonly status: NotificationDeliveryStatus;
  readonly providerMessageId: string | null;
  readonly failureReason: string | null;
  readonly pushSentAt: string | null;
  readonly pushAckedAt: string | null;
  readonly smsFallbackDueAt: string | null;
  readonly smsSentAt: string | null;
  readonly payload: Record<string, unknown>;
}

export interface NotificationRepository extends LiveTripAccessResolver {
  listGuardianTargetsForTrip(params: {
    readonly schoolId: string;
    readonly tripId: string;
    readonly studentId?: string;
  }): Promise<GuardianRecipientTarget[]>;

  upsertGuardianPreferences(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly preferences: GuardianNotificationPreferences;
  }): Promise<void>;

  insertDeliveryRecord(record: StoredNotificationDelivery): Promise<boolean>;

  acknowledgePushDelivery(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly deliveryId: string;
    readonly ackedAtIso: string;
  }): Promise<boolean>;

  claimDueUnacknowledgedPushes(nowIso: string): Promise<
    Array<{
      readonly delivery: StoredNotificationDelivery;
      readonly target: GuardianRecipientTarget | null;
    }>
  >;
}

const DEFAULT_PREFS = {
  pushEnabled: true,
  smsFallbackEnabled: true,
  quietHoursEnabled: true,
  quietHoursStart: '21:00',
  quietHoursEnd: '06:00',
  timezone: 'Africa/Nairobi',
  criticalBypassQuietHours: false,
  fcmToken: null as string | null,
  apnsToken: null as string | null,
};

/**
 * In-memory `NotificationRepository` + `LiveTripAccessResolver` for fast unit testing.
 */
export class InMemoryNotificationRepository implements NotificationRepository {
  public readonly deliveries = new Map<string, StoredNotificationDelivery>();
  private readonly dedupChannelIndex = new Set<string>();
  private readonly targetsByTrip = new Map<string, GuardianRecipientTarget[]>();
  private readonly prefsByGuardian = new Map<string, GuardianRecipientTarget['preferences']>();
  private readonly consentOverrides = new Map<string, ConsentStatus>();
  private readonly studentStatuses = new Map<
    string,
    'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION'
  >();
  private readonly attendantAssignments = new Set<string>();

  public seedGuardianTarget(tripId: string, target: GuardianRecipientTarget): void {
    const key = `${target.schoolId}:${tripId}`;
    const list = this.targetsByTrip.get(key) ?? [];
    list.push(target);
    this.targetsByTrip.set(key, list);
    this.prefsByGuardian.set(`${target.schoolId}:${target.guardianUserId}`, target.preferences);
    this.consentOverrides.set(
      `${target.schoolId}:${target.guardianUserId}:${target.studentId}`,
      target.consentStatus,
    );
  }

  public setGuardianConsent(
    schoolId: string,
    guardianUserId: string,
    studentId: string,
    status: ConsentStatus,
  ): void {
    this.consentOverrides.set(`${schoolId}:${guardianUserId}:${studentId}`, status);
  }

  public setStudentBoardingStatus(
    schoolId: string,
    tripId: string,
    studentId: string,
    status: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION',
  ): void {
    this.studentStatuses.set(`${schoolId}:${tripId}:${studentId}`, status);
  }

  public assignAttendantToTrip(schoolId: string, attendantUserId: string, tripId: string): void {
    this.attendantAssignments.add(`${schoolId}:${attendantUserId}:${tripId}`);
  }

  public async upsertGuardianPreferences(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly preferences: GuardianNotificationPreferences;
  }): Promise<void> {
    this.prefsByGuardian.set(`${params.schoolId}:${params.guardianUserId}`, {
      pushEnabled: params.preferences.pushEnabled,
      smsFallbackEnabled: params.preferences.smsFallbackEnabled,
      quietHoursEnabled: params.preferences.quietHoursEnabled,
      quietHoursStart: params.preferences.quietHoursStart,
      quietHoursEnd: params.preferences.quietHoursEnd,
      timezone: params.preferences.timezone,
      criticalBypassQuietHours: params.preferences.criticalBypassQuietHours,
      fcmToken: params.preferences.fcmToken ?? null,
      apnsToken: params.preferences.apnsToken ?? null,
    });
  }

  public async listGuardianTargetsForTrip(params: {
    readonly schoolId: string;
    readonly tripId: string;
    readonly studentId?: string;
  }): Promise<GuardianRecipientTarget[]> {
    const raw = this.targetsByTrip.get(`${params.schoolId}:${params.tripId}`) ?? [];
    return raw
      .filter((t) => !params.studentId || t.studentId === params.studentId)
      .map((t) => {
        const liveConsent =
          this.consentOverrides.get(`${t.schoolId}:${t.guardianUserId}:${t.studentId}`) ??
          t.consentStatus;
        const livePrefs =
          this.prefsByGuardian.get(`${t.schoolId}:${t.guardianUserId}`) ?? t.preferences;
        return {
          ...t,
          consentStatus: liveConsent,
          preferences: livePrefs,
        };
      });
  }

  public async resolveConsentedParentStudentsForTrip(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly tripId: string;
  }): Promise<readonly ParentStudentLiveScope[]> {
    const targets = await this.listGuardianTargetsForTrip({
      schoolId: params.schoolId,
      tripId: params.tripId,
    });
    return targets
      .filter((t) => t.guardianUserId === params.guardianUserId && t.consentStatus === 'GRANTED')
      .map((t) => ({
        studentId: t.studentId,
        studentDisplayName: t.studentDisplayName,
        boardingStatus:
          this.studentStatuses.get(`${params.schoolId}:${params.tripId}:${t.studentId}`) ??
          'ASSIGNED',
        assignedStopName: t.assignedStopName,
      }));
  }

  public async isAttendantAssignedToTrip(params: {
    readonly schoolId: string;
    readonly attendantUserId: string;
    readonly tripId: string;
  }): Promise<boolean> {
    return this.attendantAssignments.has(
      `${params.schoolId}:${params.attendantUserId}:${params.tripId}`,
    );
  }

  public async insertDeliveryRecord(record: StoredNotificationDelivery): Promise<boolean> {
    const uniqKey = `${record.schoolId}:${record.dedupKey}:${record.channel}`;
    if (this.dedupChannelIndex.has(uniqKey)) {
      return false;
    }
    this.dedupChannelIndex.add(uniqKey);
    this.deliveries.set(record.id, record);
    return true;
  }

  public async acknowledgePushDelivery(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly deliveryId: string;
    readonly ackedAtIso: string;
  }): Promise<boolean> {
    const existing = this.deliveries.get(params.deliveryId);
    if (
      !existing ||
      existing.schoolId !== params.schoolId ||
      existing.guardianUserId !== params.guardianUserId ||
      existing.status !== 'PENDING_ACK'
    ) {
      return false;
    }
    this.deliveries.set(params.deliveryId, {
      ...existing,
      status: 'ACKNOWLEDGED',
      pushAckedAt: params.ackedAtIso,
    });
    return true;
  }

  public async claimDueUnacknowledgedPushes(nowIso: string): Promise<
    Array<{
      readonly delivery: StoredNotificationDelivery;
      readonly target: GuardianRecipientTarget | null;
    }>
  > {
    const nowMs = Date.parse(nowIso);
    const out: Array<{
      readonly delivery: StoredNotificationDelivery;
      readonly target: GuardianRecipientTarget | null;
    }> = [];

    for (const [id, rec] of this.deliveries.entries()) {
      if (
        rec.status === 'PENDING_ACK' &&
        rec.pushAckedAt === null &&
        rec.smsFallbackDueAt !== null &&
        Date.parse(rec.smsFallbackDueAt) <= nowMs
      ) {
        const updated: StoredNotificationDelivery = {
          ...rec,
          status: 'ESCALATED_TO_SMS',
        };
        this.deliveries.set(id, updated);

        let matchedTarget: GuardianRecipientTarget | null = null;
        if (rec.tripId) {
          const targets = await this.listGuardianTargetsForTrip({
            schoolId: rec.schoolId,
            tripId: rec.tripId,
            ...(rec.studentId ? { studentId: rec.studentId } : {}),
          });
          matchedTarget = targets.find((t) => t.guardianUserId === rec.guardianUserId) ?? null;
        }
        out.push({ delivery: updated, target: matchedTarget });
      }
    }

    return out;
  }
}

/**
 * Production PostgreSQL `NotificationRepository` enforcing RLS tenant & parent isolation.
 */
export class PostgresNotificationRepository implements NotificationRepository {
  constructor(private readonly pool: Pool) {}

  public async upsertGuardianPreferences(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly preferences: GuardianNotificationPreferences;
  }): Promise<void> {
    await withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'PARENT', userId: params.guardianUserId },
      async (client) => {
        await client.query(
          `INSERT INTO guardian_notification_preferences (
             id, school_id, guardian_user_id, push_enabled, sms_fallback_enabled,
             quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone,
             critical_bypass_quiet_hours, fcm_token, apns_token, updated_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::boolean, $5::boolean,
             $6::boolean, $7::varchar, $8::varchar, $9::varchar,
             $10::boolean, $11::text, $12::text, now()
           )
           ON CONFLICT (school_id, guardian_user_id) DO UPDATE SET
             push_enabled = EXCLUDED.push_enabled,
             sms_fallback_enabled = EXCLUDED.sms_fallback_enabled,
             quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
             quiet_hours_start = EXCLUDED.quiet_hours_start,
             quiet_hours_end = EXCLUDED.quiet_hours_end,
             timezone = EXCLUDED.timezone,
             critical_bypass_quiet_hours = EXCLUDED.critical_bypass_quiet_hours,
             fcm_token = COALESCE(EXCLUDED.fcm_token, guardian_notification_preferences.fcm_token),
             apns_token = COALESCE(EXCLUDED.apns_token, guardian_notification_preferences.apns_token),
             updated_at = now()`,
          [
            randomUUID(),
            params.schoolId,
            params.guardianUserId,
            params.preferences.pushEnabled,
            params.preferences.smsFallbackEnabled,
            params.preferences.quietHoursEnabled,
            params.preferences.quietHoursStart,
            params.preferences.quietHoursEnd,
            params.preferences.timezone,
            params.preferences.criticalBypassQuietHours,
            params.preferences.fcmToken ?? null,
            params.preferences.apnsToken ?? null,
          ],
        );
      },
    );
  }

  public async listGuardianTargetsForTrip(params: {
    readonly schoolId: string;
    readonly tripId: string;
    readonly studentId?: string;
  }): Promise<GuardianRecipientTarget[]> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'SCHOOL_ADMIN' },
      async (client) => {
        const res = await client.query<{
          guardian_user_id: string;
          phone_e164: string | null;
          student_id: string;
          student_display_name: string;
          consent_status: ConsentStatus;
          stop_name: string | null;
          school_tz: string;
          push_enabled: boolean | null;
          sms_fallback_enabled: boolean | null;
          quiet_hours_enabled: boolean | null;
          quiet_hours_start: string | null;
          quiet_hours_end: string | null;
          pref_tz: string | null;
          critical_bypass_quiet_hours: boolean | null;
          fcm_token: string | null;
          apns_token: string | null;
        }>(
          `SELECT
             gsl.guardian_user_id,
             u.phone_e164,
             s.id AS student_id,
             s.display_name AS student_display_name,
             gsl.consent_status,
             rs.name AS stop_name,
             sc.timezone AS school_tz,
             gnp.push_enabled,
             gnp.sms_fallback_enabled,
             gnp.quiet_hours_enabled,
             gnp.quiet_hours_start,
             gnp.quiet_hours_end,
             gnp.timezone AS pref_tz,
             gnp.critical_bypass_quiet_hours,
             gnp.fcm_token,
             gnp.apns_token
           FROM trip_student_assignments tsa
           JOIN students s
             ON s.school_id = tsa.school_id AND s.id = tsa.student_id
           JOIN guardian_student_links gsl
             ON gsl.school_id = tsa.school_id AND gsl.student_id = tsa.student_id
           JOIN users u
             ON u.school_id = gsl.school_id AND u.id = gsl.guardian_user_id
           JOIN schools sc
             ON sc.id = tsa.school_id
           LEFT JOIN route_stops rs
             ON rs.school_id = tsa.school_id AND rs.id = COALESCE(tsa.pickup_stop_id, tsa.dropoff_stop_id)
           LEFT JOIN guardian_notification_preferences gnp
             ON gnp.school_id = gsl.school_id AND gnp.guardian_user_id = gsl.guardian_user_id
           WHERE tsa.school_id = $1::uuid
             AND tsa.trip_id = $2::uuid
             AND ($3::uuid IS NULL OR tsa.student_id = $3::uuid)
             AND tsa.status <> 'CANCELLED'
             AND u.is_active = true
             AND s.is_active = true`,
          [params.schoolId, params.tripId, params.studentId ?? null],
        );

        return res.rows.map((r) => ({
          schoolId: params.schoolId,
          guardianUserId: r.guardian_user_id,
          phoneE164: r.phone_e164,
          studentId: r.student_id,
          studentDisplayName: r.student_display_name,
          consentStatus: r.consent_status,
          assignedStopName: r.stop_name,
          preferences: {
            pushEnabled: r.push_enabled ?? DEFAULT_PREFS.pushEnabled,
            smsFallbackEnabled: r.sms_fallback_enabled ?? DEFAULT_PREFS.smsFallbackEnabled,
            quietHoursEnabled: r.quiet_hours_enabled ?? DEFAULT_PREFS.quietHoursEnabled,
            quietHoursStart: (r.quiet_hours_start ?? DEFAULT_PREFS.quietHoursStart).trim(),
            quietHoursEnd: (r.quiet_hours_end ?? DEFAULT_PREFS.quietHoursEnd).trim(),
            timezone: r.pref_tz ?? r.school_tz ?? DEFAULT_PREFS.timezone,
            criticalBypassQuietHours:
              r.critical_bypass_quiet_hours ?? DEFAULT_PREFS.criticalBypassQuietHours,
            fcmToken: r.fcm_token ?? null,
            apnsToken: r.apns_token ?? null,
          },
        }));
      },
    );
  }

  public async resolveConsentedParentStudentsForTrip(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly tripId: string;
  }): Promise<readonly ParentStudentLiveScope[]> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'PARENT', userId: params.guardianUserId },
      async (client) => {
        const res = await client.query<{
          student_id: string;
          display_name: string;
          status: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION' | 'CANCELLED';
          stop_name: string | null;
        }>(
          `SELECT
             s.id AS student_id,
             s.display_name,
             tsa.status,
             rs.name AS stop_name
           FROM guardian_student_links gsl
           JOIN students s
             ON s.school_id = gsl.school_id AND s.id = gsl.student_id
           JOIN trip_student_assignments tsa
             ON tsa.school_id = gsl.school_id AND tsa.student_id = gsl.student_id
           LEFT JOIN route_stops rs
             ON rs.school_id = tsa.school_id AND rs.id = COALESCE(tsa.pickup_stop_id, tsa.dropoff_stop_id)
           WHERE gsl.school_id = $1::uuid
             AND gsl.guardian_user_id = $2::uuid
             AND gsl.consent_status = 'GRANTED'
             AND tsa.trip_id = $3::uuid
             AND tsa.status <> 'CANCELLED'
             AND s.is_active = true`,
          [params.schoolId, params.guardianUserId, params.tripId],
        );

        return res.rows.map((r) => ({
          studentId: r.student_id,
          studentDisplayName: r.display_name,
          boardingStatus: r.status === 'CANCELLED' ? 'ASSIGNED' : r.status,
          assignedStopName: r.stop_name,
        }));
      },
    );
  }

  public async isAttendantAssignedToTrip(params: {
    readonly schoolId: string;
    readonly attendantUserId: string;
    readonly tripId: string;
  }): Promise<boolean> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'ATTENDANT', userId: params.attendantUserId },
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id
           FROM trips
           WHERE school_id = $1::uuid
             AND id = $2::uuid
             AND attendant_user_id = $3::uuid
             AND status IN ('SCHEDULED', 'IN_PROGRESS')`,
          [params.schoolId, params.tripId, params.attendantUserId],
        );
        return (res.rowCount ?? 0) > 0;
      },
    );
  }

  public async insertDeliveryRecord(record: StoredNotificationDelivery): Promise<boolean> {
    return withTenantContext(
      this.pool,
      { schoolId: record.schoolId, role: 'SCHOOL_ADMIN' },
      async (client) => {
        const ins = await client.query(
          `INSERT INTO notification_deliveries (
             id, school_id, guardian_user_id, student_id, trip_id,
             event_type, dedup_key, channel, status, provider_message_id,
             failure_reason, push_sent_at, push_acked_at, sms_fallback_due_at,
             sms_sent_at, payload, updated_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
             $6::varchar, $7::varchar, $8::varchar, $9::varchar, $10::varchar,
             $11::text, $12::timestamptz, $13::timestamptz, $14::timestamptz,
             $15::timestamptz, $16::jsonb, now()
           )
           ON CONFLICT (school_id, dedup_key, channel) DO NOTHING`,
          [
            record.id,
            record.schoolId,
            record.guardianUserId,
            record.studentId,
            record.tripId,
            record.eventType,
            record.dedupKey,
            record.channel,
            record.status,
            record.providerMessageId,
            record.failureReason,
            record.pushSentAt,
            record.pushAckedAt,
            record.smsFallbackDueAt,
            record.smsSentAt,
            JSON.stringify(record.payload),
          ],
        );
        return (ins.rowCount ?? 0) > 0;
      },
    );
  }

  public async acknowledgePushDelivery(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly deliveryId: string;
    readonly ackedAtIso: string;
  }): Promise<boolean> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'PARENT', userId: params.guardianUserId },
      async (client) => {
        const upd = await client.query(
          `UPDATE notification_deliveries
           SET
             status = 'ACKNOWLEDGED',
             push_acked_at = $4::timestamptz,
             updated_at = now()
           WHERE school_id = $1::uuid
             AND id = $2::uuid
             AND guardian_user_id = $3::uuid
             AND status = 'PENDING_ACK'`,
          [params.schoolId, params.deliveryId, params.guardianUserId, params.ackedAtIso],
        );
        return (upd.rowCount ?? 0) > 0;
      },
    );
  }

  public async claimDueUnacknowledgedPushes(nowIso: string): Promise<
    Array<{
      readonly delivery: StoredNotificationDelivery;
      readonly target: GuardianRecipientTarget | null;
    }>
  > {
    const claimedRows = await withPlatformAdminContext(this.pool, {}, async (client) => {
      const res = await client.query<{
        id: string;
        school_id: string;
        guardian_user_id: string;
        student_id: string | null;
        trip_id: string | null;
        event_type: string;
        dedup_key: string;
        channel: NotificationDeliveryChannel;
        status: NotificationDeliveryStatus;
        provider_message_id: string | null;
        failure_reason: string | null;
        push_sent_at: Date | string | null;
        push_acked_at: Date | string | null;
        sms_fallback_due_at: Date | string | null;
        sms_sent_at: Date | string | null;
        payload: Record<string, unknown>;
      }>(
        `UPDATE notification_deliveries
         SET status = 'ESCALATED_TO_SMS', updated_at = now()
         WHERE id IN (
           SELECT id
           FROM notification_deliveries
           WHERE status = 'PENDING_ACK'
             AND push_acked_at IS NULL
             AND sms_fallback_due_at IS NOT NULL
             AND sms_fallback_due_at <= $1::timestamptz
           ORDER BY sms_fallback_due_at ASC
           LIMIT 100
           FOR UPDATE SKIP LOCKED
         )
         RETURNING
           id, school_id, guardian_user_id, student_id, trip_id,
           event_type, dedup_key, channel, status, provider_message_id,
           failure_reason, push_sent_at, push_acked_at, sms_fallback_due_at,
           sms_sent_at, payload`,
        [nowIso],
      );
      return res.rows;
    });

    const out: Array<{
      readonly delivery: StoredNotificationDelivery;
      readonly target: GuardianRecipientTarget | null;
    }> = [];

    for (const r of claimedRows) {
      const toIso = (val: Date | string | null): string | null =>
        val instanceof Date ? val.toISOString() : typeof val === 'string' ? val : null;

      const delivery: StoredNotificationDelivery = {
        id: r.id,
        schoolId: r.school_id,
        guardianUserId: r.guardian_user_id,
        studentId: r.student_id,
        tripId: r.trip_id,
        eventType: r.event_type,
        dedupKey: r.dedup_key,
        channel: r.channel,
        status: r.status,
        providerMessageId: r.provider_message_id,
        failureReason: r.failure_reason,
        pushSentAt: toIso(r.push_sent_at),
        pushAckedAt: toIso(r.push_acked_at),
        smsFallbackDueAt: toIso(r.sms_fallback_due_at),
        smsSentAt: toIso(r.sms_sent_at),
        payload: r.payload ?? {},
      };

      let target: GuardianRecipientTarget | null = null;
      if (r.trip_id) {
        const candidates = await this.listGuardianTargetsForTrip({
          schoolId: r.school_id,
          tripId: r.trip_id,
          ...(r.student_id ? { studentId: r.student_id } : {}),
        });
        target = candidates.find((c) => c.guardianUserId === r.guardian_user_id) ?? null;
      }

      out.push({ delivery, target });
    }

    return out;
  }
}
