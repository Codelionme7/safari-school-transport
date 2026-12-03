-- Up Migration
-- Safari School Transport: Step 5 Geospatial Route Corridors, Journey State & Idempotent Domain Events

ALTER TABLE routes
  ADD COLUMN IF NOT EXISTS corridor_geog GEOGRAPHY(LineString, 4326),
  ADD COLUMN IF NOT EXISTS corridor_buffer_meters NUMERIC(7, 2) NOT NULL DEFAULT 250.00 CHECK (
    corridor_buffer_meters BETWEEN 20 AND 10000
  );

CREATE INDEX IF NOT EXISTS idx_routes_corridor_gist
  ON routes USING GIST (corridor_geog);

ALTER TABLE route_stops
  ADD COLUMN IF NOT EXISTS exit_radius_meters NUMERIC(7, 2) CHECK (
    exit_radius_meters IS NULL OR exit_radius_meters >= geofence_radius_meters
  ),
  ADD COLUMN IF NOT EXISTS is_school_terminal BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE trips
  ADD COLUMN IF NOT EXISTS journey_state VARCHAR(32) NOT NULL DEFAULT 'SCHEDULED' CHECK (
    journey_state IN (
      'SCHEDULED',
      'EN_ROUTE_PICKUP',
      'APPROACHING_STOP',
      'AT_STOP',
      'BOARDING_WINDOW',
      'EN_ROUTE_SCHOOL',
      'COMPLETED',
      'CANCELLED',
      'EXCEPTION_DELAY',
      'EXCEPTION_DEVIATION',
      'EXCEPTION_GPS_LOSS'
    )
  ),
  ADD COLUMN IF NOT EXISTS current_stop_id UUID,
  ADD COLUMN IF NOT EXISTS last_telemetry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS state_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_trips_active_gps_watchdog
  ON trips (status, journey_state, last_telemetry_at)
  WHERE status = 'IN_PROGRESS';

CREATE TABLE IF NOT EXISTS journey_domain_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  trip_id UUID NOT NULL,
  route_id UUID NOT NULL,
  bus_id UUID NOT NULL,
  stop_id UUID,
  event_type VARCHAR(48) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  previous_state VARCHAR(32) NOT NULL,
  current_state VARCHAR(32) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT jde_trip_same_school_fk
    FOREIGN KEY (school_id, trip_id) REFERENCES trips(school_id, id) ON DELETE CASCADE,
  CONSTRAINT jde_bus_same_school_fk
    FOREIGN KEY (school_id, bus_id) REFERENCES buses(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT jde_school_idempotency_unique UNIQUE (school_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_jde_school_trip_occurred
  ON journey_domain_events (school_id, trip_id, occurred_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE journey_domain_events TO safari_app;

ALTER TABLE journey_domain_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE journey_domain_events FORCE ROW LEVEL SECURITY;

CREATE POLICY journey_domain_events_isolation_policy ON journey_domain_events
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

-- Down Migration
DROP POLICY IF EXISTS journey_domain_events_isolation_policy ON journey_domain_events;
ALTER TABLE IF EXISTS journey_domain_events DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS journey_domain_events;

DROP INDEX IF EXISTS idx_trips_active_gps_watchdog;
ALTER TABLE trips
  DROP COLUMN IF EXISTS state_snapshot,
  DROP COLUMN IF EXISTS last_telemetry_at,
  DROP COLUMN IF EXISTS current_stop_id,
  DROP COLUMN IF EXISTS journey_state;

ALTER TABLE route_stops
  DROP COLUMN IF EXISTS is_school_terminal,
  DROP COLUMN IF EXISTS exit_radius_meters;

DROP INDEX IF EXISTS idx_routes_corridor_gist;
ALTER TABLE routes
  DROP COLUMN IF EXISTS corridor_buffer_meters,
  DROP COLUMN IF EXISTS corridor_geog;
