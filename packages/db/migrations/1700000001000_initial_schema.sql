-- Up Migration
-- Safari School Transport: Multi-Tenant Relational & PostGIS Schema

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Non-superuser, NOBYPASSRLS role assumed inside application transactions via SET LOCAL ROLE.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'safari_app') THEN
    CREATE ROLE safari_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
    CREATE TYPE user_role AS ENUM (
      'PARENT',
      'DRIVER',
      'ATTENDANT',
      'SCHOOL_ADMIN',
      'PLATFORM_ADMIN'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'consent_status') THEN
    CREATE TYPE consent_status AS ENUM (
      'PENDING',
      'GRANTED',
      'REVOKED'
    );
  END IF;
END
$$;

-- 1. Tenants (Schools)
CREATE TABLE schools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(160) NOT NULL,
  slug VARCHAR(100) NOT NULL UNIQUE,
  country_code CHAR(2) NOT NULL DEFAULT 'KE',
  timezone VARCHAR(64) NOT NULL DEFAULT 'Africa/Nairobi',
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')),
  retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 7 AND 365),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Users (scoped to school_id except PLATFORM_ADMIN)
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID REFERENCES schools(id) ON DELETE RESTRICT,
  role user_role NOT NULL,
  email VARCHAR(255),
  phone_e164 VARCHAR(20),
  full_name VARCHAR(160) NOT NULL,
  external_auth_id VARCHAR(128),
  is_active BOOLEAN NOT NULL DEFAULT true,
  anonymized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_school_required_for_non_platform CHECK (
    role = 'PLATFORM_ADMIN' OR school_id IS NOT NULL
  ),
  CONSTRAINT users_school_id_id_unique UNIQUE (school_id, id)
);

CREATE UNIQUE INDEX idx_users_school_email_unique
  ON users (school_id, lower(email))
  WHERE email IS NOT NULL AND anonymized_at IS NULL;

CREATE INDEX idx_users_school_role ON users (school_id, role);

-- 3. Students (separated from user accounts for privacy minimization)
CREATE TABLE students (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  student_code VARCHAR(64) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  grade_level VARCHAR(32),
  rfid_tag_hash VARCHAR(128),
  is_active BOOLEAN NOT NULL DEFAULT true,
  anonymized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT students_school_id_id_unique UNIQUE (school_id, id),
  CONSTRAINT students_school_code_unique UNIQUE (school_id, student_code)
);

CREATE INDEX idx_students_school_active ON students (school_id, is_active);

-- 4. Guardian-Student Consent Links
CREATE TABLE guardian_student_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  guardian_user_id UUID NOT NULL,
  student_id UUID NOT NULL,
  relationship VARCHAR(40) NOT NULL DEFAULT 'GUARDIAN',
  consent_status consent_status NOT NULL DEFAULT 'PENDING',
  consent_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consent_granted_at TIMESTAMPTZ,
  consent_revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gsl_guardian_same_school_fk
    FOREIGN KEY (school_id, guardian_user_id) REFERENCES users(school_id, id) ON DELETE CASCADE,
  CONSTRAINT gsl_student_same_school_fk
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id) ON DELETE CASCADE,
  CONSTRAINT gsl_unique_link UNIQUE (school_id, guardian_user_id, student_id)
);

CREATE INDEX idx_gsl_guardian ON guardian_student_links (school_id, guardian_user_id, consent_status);
CREATE INDEX idx_gsl_student ON guardian_student_links (school_id, student_id, consent_status);

-- 5. Buses
CREATE TABLE buses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  registration_number VARCHAR(32) NOT NULL,
  fleet_code VARCHAR(32) NOT NULL,
  device_id UUID NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 120),
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'MAINTENANCE', 'RETIRED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT buses_school_id_id_unique UNIQUE (school_id, id),
  CONSTRAINT buses_school_reg_unique UNIQUE (school_id, registration_number),
  CONSTRAINT buses_school_device_unique UNIQUE (school_id, device_id)
);

-- 6. Routes
CREATE TABLE routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(40) NOT NULL,
  direction VARCHAR(24) NOT NULL DEFAULT 'MORNING' CHECK (direction IN ('MORNING', 'AFTERNOON', 'SPECIAL')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT routes_school_id_id_unique UNIQUE (school_id, id),
  CONSTRAINT routes_school_code_unique UNIQUE (school_id, code)
);

-- 7. Route Stops (PostGIS GEOGRAPHY(Point, 4326) + geofence radius)
CREATE TABLE route_stops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  route_id UUID NOT NULL,
  sequence_order INTEGER NOT NULL CHECK (sequence_order >= 1),
  name VARCHAR(120) NOT NULL,
  location GEOGRAPHY(Point, 4326) NOT NULL,
  geofence_radius_meters NUMERIC(7, 2) NOT NULL DEFAULT 75.00 CHECK (geofence_radius_meters BETWEEN 10 AND 2000),
  scheduled_offset_minutes INTEGER NOT NULL DEFAULT 0 CHECK (scheduled_offset_minutes >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT route_stops_route_same_school_fk
    FOREIGN KEY (school_id, route_id) REFERENCES routes(school_id, id) ON DELETE CASCADE,
  CONSTRAINT route_stops_school_id_id_unique UNIQUE (school_id, id),
  CONSTRAINT route_stops_route_seq_unique UNIQUE (route_id, sequence_order)
);

CREATE INDEX idx_route_stops_location_gist ON route_stops USING GIST (location);
CREATE INDEX idx_route_stops_school_route ON route_stops (school_id, route_id);

-- 8. Trips
CREATE TABLE trips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  route_id UUID NOT NULL,
  bus_id UUID NOT NULL,
  driver_user_id UUID NOT NULL,
  attendant_user_id UUID,
  service_date DATE NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'SCHEDULED' CHECK (
    status IN ('SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'EMERGENCY_HALTED')
  ),
  scheduled_departure_at TIMESTAMPTZ NOT NULL,
  actual_departure_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT trips_route_same_school_fk
    FOREIGN KEY (school_id, route_id) REFERENCES routes(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT trips_bus_same_school_fk
    FOREIGN KEY (school_id, bus_id) REFERENCES buses(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT trips_driver_same_school_fk
    FOREIGN KEY (school_id, driver_user_id) REFERENCES users(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT trips_attendant_same_school_fk
    FOREIGN KEY (school_id, attendant_user_id) REFERENCES users(school_id, id) ON DELETE SET NULL (attendant_user_id),
  CONSTRAINT trips_school_id_id_unique UNIQUE (school_id, id)
);

CREATE INDEX idx_trips_school_date_status ON trips (school_id, service_date, status);
CREATE INDEX idx_trips_school_bus ON trips (school_id, bus_id, service_date);

-- 9. Trip Student Assignments
CREATE TABLE trip_student_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  trip_id UUID NOT NULL,
  student_id UUID NOT NULL,
  pickup_stop_id UUID,
  dropoff_stop_id UUID,
  status VARCHAR(24) NOT NULL DEFAULT 'ASSIGNED' CHECK (
    status IN ('ASSIGNED', 'BOARDED', 'ALIGHTED', 'ABSENT', 'CANCELLED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tsa_trip_same_school_fk
    FOREIGN KEY (school_id, trip_id) REFERENCES trips(school_id, id) ON DELETE CASCADE,
  CONSTRAINT tsa_student_same_school_fk
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id) ON DELETE CASCADE,
  CONSTRAINT tsa_pickup_stop_same_school_fk
    FOREIGN KEY (school_id, pickup_stop_id) REFERENCES route_stops(school_id, id) ON DELETE SET NULL (pickup_stop_id),
  CONSTRAINT tsa_dropoff_stop_same_school_fk
    FOREIGN KEY (school_id, dropoff_stop_id) REFERENCES route_stops(school_id, id) ON DELETE SET NULL (dropoff_stop_id),
  CONSTRAINT tsa_unique_trip_student UNIQUE (school_id, trip_id, student_id)
);

CREATE INDEX idx_tsa_school_student ON trip_student_assignments (school_id, student_id);

-- 10. Telemetry Points (Monthly Range Partitioned on device_ts)
CREATE TABLE telemetry_points (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  bus_id UUID NOT NULL,
  trip_id UUID,
  device_id UUID NOT NULL,
  location GEOGRAPHY(Point, 4326) NOT NULL,
  speed_kmh NUMERIC(6, 2) NOT NULL CHECK (speed_kmh >= 0 AND speed_kmh <= 240),
  heading_deg NUMERIC(5, 2) NOT NULL CHECK (heading_deg >= 0 AND heading_deg <= 360),
  ignition_on BOOLEAN NOT NULL,
  battery_pct NUMERIC(5, 2) CHECK (battery_pct >= 0 AND battery_pct <= 100),
  accuracy_meters NUMERIC(6, 2) CHECK (accuracy_meters >= 0),
  door_state VARCHAR(16) NOT NULL DEFAULT 'unknown' CHECK (door_state IN ('open', 'closed', 'unknown')),
  panic_button_pressed BOOLEAN NOT NULL DEFAULT false,
  synthetic BOOLEAN NOT NULL DEFAULT false,
  device_ts TIMESTAMPTZ NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, device_ts),
  CONSTRAINT telemetry_bus_same_school_fk
    FOREIGN KEY (school_id, bus_id) REFERENCES buses(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT telemetry_trip_same_school_fk
    FOREIGN KEY (school_id, trip_id) REFERENCES trips(school_id, id) ON DELETE SET NULL (trip_id)
) PARTITION BY RANGE (device_ts);

CREATE INDEX idx_telemetry_school_bus_ts ON telemetry_points (school_id, bus_id, device_ts DESC);
CREATE INDEX idx_telemetry_school_trip_ts ON telemetry_points (school_id, trip_id, device_ts DESC);
CREATE INDEX idx_telemetry_location_gist ON telemetry_points USING GIST (location);

-- Helper to idempotently create a monthly partition for telemetry_points
CREATE OR REPLACE FUNCTION ensure_telemetry_partition(target_month DATE)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  month_start TIMESTAMPTZ := date_trunc('month', target_month)::timestamptz;
  month_end TIMESTAMPTZ := (date_trunc('month', target_month) + INTERVAL '1 month')::timestamptz;
  part_name TEXT := format('telemetry_points_%s', to_char(month_start, 'YYYY_MM'));
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF telemetry_points FOR VALUES FROM (%L) TO (%L)',
    part_name,
    month_start,
    month_end
  );
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO safari_app', part_name);
  RETURN part_name;
END;
$$;

-- Pre-create partitions from 6 months back through 6 months ahead
DO $$
DECLARE
  m INTEGER;
BEGIN
  FOR m IN -6..6 LOOP
    PERFORM ensure_telemetry_partition((date_trunc('month', CURRENT_DATE) + make_interval(months => m))::date);
  END LOOP;
END
$$;

-- 11. Anonymized / Aggregated Route Telemetry Metrics (Retention Archive)
CREATE TABLE telemetry_route_metrics_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  route_id UUID,
  metric_date DATE NOT NULL,
  point_count INTEGER NOT NULL CHECK (point_count >= 0),
  avg_speed_kmh NUMERIC(6, 2) NOT NULL DEFAULT 0,
  max_speed_kmh NUMERIC(6, 2) NOT NULL DEFAULT 0,
  overspeed_point_count INTEGER NOT NULL DEFAULT 0 CHECK (overspeed_point_count >= 0),
  panic_event_count INTEGER NOT NULL DEFAULT 0 CHECK (panic_event_count >= 0),
  avg_battery_pct NUMERIC(5, 2),
  approx_distance_km NUMERIC(10, 3) NOT NULL DEFAULT 0,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT trmd_route_same_school_fk
    FOREIGN KEY (school_id, route_id) REFERENCES routes(school_id, id) ON DELETE SET NULL (route_id),
  CONSTRAINT trmd_unique_bucket UNIQUE NULLS NOT DISTINCT (school_id, route_id, metric_date)
);

CREATE INDEX idx_trmd_school_date ON telemetry_route_metrics_daily (school_id, metric_date DESC);

-- 12. Boarding Events (Idempotent + Override Audit)
CREATE TABLE boarding_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  trip_id UUID NOT NULL,
  bus_id UUID NOT NULL,
  student_id UUID NOT NULL,
  stop_id UUID,
  actor_user_id UUID NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  action VARCHAR(20) NOT NULL CHECK (action IN ('BOARDED', 'ALIGHTED', 'ABSENT', 'NO_SHOW')),
  verification_method VARCHAR(24) NOT NULL CHECK (verification_method IN ('RFID', 'NFC', 'QR', 'MANUAL_PIN')),
  verified BOOLEAN NOT NULL DEFAULT true,
  override_flag BOOLEAN NOT NULL DEFAULT false,
  override_reason TEXT,
  location GEOGRAPHY(Point, 4326),
  device_ts TIMESTAMPTZ NOT NULL,
  server_ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT boarding_trip_same_school_fk
    FOREIGN KEY (school_id, trip_id) REFERENCES trips(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT boarding_bus_same_school_fk
    FOREIGN KEY (school_id, bus_id) REFERENCES buses(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT boarding_student_same_school_fk
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT boarding_stop_same_school_fk
    FOREIGN KEY (school_id, stop_id) REFERENCES route_stops(school_id, id) ON DELETE SET NULL (stop_id),
  CONSTRAINT boarding_actor_same_school_fk
    FOREIGN KEY (school_id, actor_user_id) REFERENCES users(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT boarding_school_idempotency_unique UNIQUE (school_id, idempotency_key),
  CONSTRAINT boarding_override_requires_reason CHECK (
    NOT override_flag OR (override_reason IS NOT NULL AND length(trim(override_reason)) > 0)
  )
);

CREATE INDEX idx_boarding_school_trip_ts ON boarding_events (school_id, trip_id, device_ts DESC);
CREATE INDEX idx_boarding_school_student_ts ON boarding_events (school_id, student_id, device_ts DESC);
CREATE INDEX idx_boarding_location_gist ON boarding_events USING GIST (location);

-- 13. Append-Only Audit Logs
CREATE TABLE audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID REFERENCES schools(id) ON DELETE RESTRICT,
  actor_user_id UUID,
  actor_role user_role NOT NULL,
  action VARCHAR(80) NOT NULL,
  resource_type VARCHAR(64) NOT NULL,
  resource_id VARCHAR(128) NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT audit_logs_school_required_unless_platform CHECK (
    actor_role = 'PLATFORM_ADMIN' OR school_id IS NOT NULL
  )
);

CREATE INDEX idx_audit_logs_school_ts ON audit_logs (school_id, created_at DESC);
CREATE INDEX idx_audit_logs_resource ON audit_logs (school_id, resource_type, resource_id);

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only; UPDATE and DELETE are prohibited'
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();

-- Down Migration
DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;
DROP FUNCTION IF EXISTS prevent_audit_log_mutation();
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS boarding_events;
DROP TABLE IF EXISTS telemetry_route_metrics_daily;
DROP FUNCTION IF EXISTS ensure_telemetry_partition(DATE);
DROP TABLE IF EXISTS telemetry_points;
DROP TABLE IF EXISTS trip_student_assignments;
DROP TABLE IF EXISTS trips;
DROP TABLE IF EXISTS route_stops;
DROP TABLE IF EXISTS routes;
DROP TABLE IF EXISTS buses;
DROP TABLE IF EXISTS guardian_student_links;
DROP TABLE IF EXISTS students;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS schools;
DROP TYPE IF EXISTS consent_status;
DROP TYPE IF EXISTS user_role;
