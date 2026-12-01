-- Up Migration
-- Safari School Transport: Step 4 Per-Bus Tracker Credentials & Telemetry Extensions

ALTER TABLE buses
  ADD COLUMN IF NOT EXISTS tracker_token_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS tracker_last_seq BIGINT CHECK (tracker_last_seq IS NULL OR tracker_last_seq >= 0);

CREATE INDEX IF NOT EXISTS idx_buses_school_device_status
  ON buses (school_id, id, device_id, status);

ALTER TABLE telemetry_points
  ADD COLUMN IF NOT EXISTS battery_mv INTEGER CHECK (
    battery_mv IS NULL OR (battery_mv >= 0 AND battery_mv <= 60000)
  ),
  ADD COLUMN IF NOT EXISTS seq BIGINT CHECK (seq IS NULL OR seq >= 0);

-- Down Migration
ALTER TABLE telemetry_points
  DROP COLUMN IF EXISTS seq,
  DROP COLUMN IF EXISTS battery_mv;

DROP INDEX IF EXISTS idx_buses_school_device_status;

ALTER TABLE buses
  DROP COLUMN IF EXISTS tracker_last_seq,
  DROP COLUMN IF EXISTS tracker_token_hash;
