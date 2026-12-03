-- Up Migration
-- Safari School Transport: Step 6 Offline Boarding Sync, Guardian Preferences & Notification Failover

-- 1. Expand boarding_events to support EXCEPTION + offline out-of-order tracking
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'boarding_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%BOARDED%'
  LOOP
    EXECUTE format('ALTER TABLE boarding_events DROP CONSTRAINT %I', r.conname);
  END LOOP;
END
$$;

ALTER TABLE boarding_events
  ADD COLUMN IF NOT EXISTS exception_code VARCHAR(64),
  ADD COLUMN IF NOT EXISTS exception_notes TEXT,
  ADD COLUMN IF NOT EXISTS superseded_by_newer BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS clock_skew_clamped BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE boarding_events
  ADD CONSTRAINT boarding_events_action_step6_check CHECK (
    action IN ('BOARDED', 'ALIGHTED', 'ABSENT', 'NO_SHOW', 'EXCEPTION')
  );

-- 2. Expand trip_student_assignments for deterministic device_ts LWW reconciliation & EXCEPTION state
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'trip_student_assignments'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%ASSIGNED%'
  LOOP
    EXECUTE format('ALTER TABLE trip_student_assignments DROP CONSTRAINT %I', r.conname);
  END LOOP;
END
$$;

ALTER TABLE trip_student_assignments
  ADD COLUMN IF NOT EXISTS last_event_device_ts TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_boarding_event_id UUID;

ALTER TABLE trip_student_assignments
  ADD CONSTRAINT tsa_status_step6_check CHECK (
    status IN ('ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'EXCEPTION', 'CANCELLED')
  );

-- 3. Guardian Notification Preferences (Push tokens, Quiet Hours & SMS Fallback toggle)
CREATE TABLE IF NOT EXISTS guardian_notification_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  guardian_user_id UUID NOT NULL,
  push_enabled BOOLEAN NOT NULL DEFAULT true,
  sms_fallback_enabled BOOLEAN NOT NULL DEFAULT true,
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT true,
  quiet_hours_start CHAR(5) NOT NULL DEFAULT '21:00',
  quiet_hours_end CHAR(5) NOT NULL DEFAULT '06:00',
  timezone VARCHAR(64) NOT NULL DEFAULT 'Africa/Nairobi',
  critical_bypass_quiet_hours BOOLEAN NOT NULL DEFAULT false,
  fcm_token TEXT,
  apns_token TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gnp_guardian_same_school_fk
    FOREIGN KEY (school_id, guardian_user_id) REFERENCES users(school_id, id) ON DELETE CASCADE,
  CONSTRAINT gnp_school_guardian_unique UNIQUE (school_id, guardian_user_id)
);

CREATE INDEX IF NOT EXISTS idx_gnp_school_guardian
  ON guardian_notification_preferences (school_id, guardian_user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE guardian_notification_preferences TO safari_app;

ALTER TABLE guardian_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_notification_preferences FORCE ROW LEVEL SECURITY;

CREATE POLICY guardian_notification_prefs_select_policy ON guardian_notification_preferences
  FOR SELECT
  USING (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY guardian_notification_prefs_write_policy ON guardian_notification_preferences
  FOR INSERT
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND app_current_role() IN ('SCHOOL_ADMIN', 'PARENT')
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY guardian_notification_prefs_update_policy ON guardian_notification_preferences
  FOR UPDATE
  USING (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND app_current_role() IN ('SCHOOL_ADMIN', 'PARENT')
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  )
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND app_current_role() IN ('SCHOOL_ADMIN', 'PARENT')
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY guardian_notification_prefs_delete_policy ON guardian_notification_preferences
  FOR DELETE
  USING (
    app_is_platform_admin()
    OR (school_id = app_current_school_id() AND app_current_role() = 'SCHOOL_ADMIN')
  );

-- 4. Notification Deliveries (Push ACK tracking, SMS failover queue & suppression audit)
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  guardian_user_id UUID NOT NULL,
  student_id UUID,
  trip_id UUID,
  event_type VARCHAR(64) NOT NULL,
  dedup_key VARCHAR(180) NOT NULL,
  channel VARCHAR(16) NOT NULL CHECK (
    channel IN ('PUSH_FCM', 'PUSH_APNS', 'SMS', 'WEBSOCKET', 'NONE')
  ),
  status VARCHAR(32) NOT NULL CHECK (
    status IN (
      'PENDING_ACK',
      'ACKNOWLEDGED',
      'DELIVERED',
      'FAILED',
      'SUPPRESSED_QUIET_HOURS',
      'SUPPRESSED_NO_CONSENT',
      'SUPPRESSED_RATE_LIMITED',
      'ESCALATED_TO_SMS'
    )
  ),
  provider_message_id VARCHAR(160),
  failure_reason TEXT,
  push_sent_at TIMESTAMPTZ,
  push_acked_at TIMESTAMPTZ,
  sms_fallback_due_at TIMESTAMPTZ,
  sms_sent_at TIMESTAMPTZ,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT nd_guardian_same_school_fk
    FOREIGN KEY (school_id, guardian_user_id) REFERENCES users(school_id, id) ON DELETE CASCADE,
  CONSTRAINT nd_school_dedup_channel_unique UNIQUE (school_id, dedup_key, channel)
);

CREATE INDEX IF NOT EXISTS idx_nd_pending_ack_due
  ON notification_deliveries (status, sms_fallback_due_at)
  WHERE status = 'PENDING_ACK';

CREATE INDEX IF NOT EXISTS idx_nd_school_guardian_created
  ON notification_deliveries (school_id, guardian_user_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE notification_deliveries TO safari_app;

ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_deliveries FORCE ROW LEVEL SECURITY;

CREATE POLICY notification_deliveries_select_policy ON notification_deliveries
  FOR SELECT
  USING (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY notification_deliveries_write_policy ON notification_deliveries
  FOR INSERT
  WITH CHECK (
    app_is_platform_admin()
    OR school_id = app_current_school_id()
  );

CREATE POLICY notification_deliveries_update_policy ON notification_deliveries
  FOR UPDATE
  USING (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  )
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY notification_deliveries_delete_policy ON notification_deliveries
  FOR DELETE
  USING (
    app_is_platform_admin()
    OR (school_id = app_current_school_id() AND app_current_role() = 'SCHOOL_ADMIN')
  );

-- Down Migration
DROP POLICY IF EXISTS notification_deliveries_delete_policy ON notification_deliveries;
DROP POLICY IF EXISTS notification_deliveries_update_policy ON notification_deliveries;
DROP POLICY IF EXISTS notification_deliveries_write_policy ON notification_deliveries;
DROP POLICY IF EXISTS notification_deliveries_select_policy ON notification_deliveries;
ALTER TABLE IF EXISTS notification_deliveries DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS notification_deliveries;

DROP POLICY IF EXISTS guardian_notification_prefs_delete_policy ON guardian_notification_preferences;
DROP POLICY IF EXISTS guardian_notification_prefs_update_policy ON guardian_notification_preferences;
DROP POLICY IF EXISTS guardian_notification_prefs_write_policy ON guardian_notification_preferences;
DROP POLICY IF EXISTS guardian_notification_prefs_select_policy ON guardian_notification_preferences;
ALTER TABLE IF EXISTS guardian_notification_preferences DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS guardian_notification_preferences;

ALTER TABLE trip_student_assignments
  DROP CONSTRAINT IF EXISTS tsa_status_step6_check,
  DROP COLUMN IF EXISTS last_boarding_event_id,
  DROP COLUMN IF EXISTS last_event_device_ts;

ALTER TABLE trip_student_assignments
  ADD CONSTRAINT trip_student_assignments_status_check CHECK (
    status IN ('ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'CANCELLED')
  );

ALTER TABLE boarding_events
  DROP CONSTRAINT IF EXISTS boarding_events_action_step6_check,
  DROP COLUMN IF EXISTS clock_skew_clamped,
  DROP COLUMN IF EXISTS superseded_by_newer,
  DROP COLUMN IF EXISTS exception_notes,
  DROP COLUMN IF EXISTS exception_code;

ALTER TABLE boarding_events
  ADD CONSTRAINT boarding_events_action_check CHECK (
    action IN ('BOARDED', 'ALIGHTED', 'ABSENT', 'NO_SHOW')
  );
