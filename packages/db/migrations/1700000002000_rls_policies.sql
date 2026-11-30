-- Up Migration
-- Safari School Transport: PostgreSQL Row-Level Security (RLS) & Transaction Context Helpers

CREATE OR REPLACE FUNCTION app_current_school_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_school_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_current_role()
RETURNS user_role
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_role', true), '')::user_role;
$$;

CREATE OR REPLACE FUNCTION app_current_user_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_is_platform_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(NULLIF(current_setting('app.current_role', true), '') = 'PLATFORM_ADMIN', false);
$$;

-- Grant least-privilege table permissions to safari_app
GRANT USAGE ON SCHEMA public TO safari_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  schools,
  users,
  students,
  guardian_student_links,
  buses,
  routes,
  route_stops,
  trips,
  trip_student_assignments,
  telemetry_points,
  telemetry_route_metrics_daily,
  boarding_events
TO safari_app;

-- audit_logs is strictly append-only for safari_app
GRANT SELECT, INSERT ON TABLE audit_logs TO safari_app;
GRANT EXECUTE ON FUNCTION
  app_current_school_id(),
  app_current_role(),
  app_current_user_id(),
  app_is_platform_admin()
TO safari_app;

-- Enable & FORCE RLS on all multi-tenant tables
ALTER TABLE schools ENABLE ROW LEVEL SECURITY;
ALTER TABLE schools FORCE ROW LEVEL SECURITY;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;

ALTER TABLE students ENABLE ROW LEVEL SECURITY;
ALTER TABLE students FORCE ROW LEVEL SECURITY;

ALTER TABLE guardian_student_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_student_links FORCE ROW LEVEL SECURITY;

ALTER TABLE buses ENABLE ROW LEVEL SECURITY;
ALTER TABLE buses FORCE ROW LEVEL SECURITY;

ALTER TABLE routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE routes FORCE ROW LEVEL SECURITY;

ALTER TABLE route_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE route_stops FORCE ROW LEVEL SECURITY;

ALTER TABLE trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE trips FORCE ROW LEVEL SECURITY;

ALTER TABLE trip_student_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE trip_student_assignments FORCE ROW LEVEL SECURITY;

ALTER TABLE telemetry_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry_points FORCE ROW LEVEL SECURITY;

ALTER TABLE telemetry_route_metrics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry_route_metrics_daily FORCE ROW LEVEL SECURITY;

ALTER TABLE boarding_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE boarding_events FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

-- Schools: tenant can read own school record; only PLATFORM_ADMIN can mutate schools
CREATE POLICY schools_select_policy ON schools
  FOR SELECT
  USING (app_is_platform_admin() OR id = app_current_school_id());

CREATE POLICY schools_insert_policy ON schools
  FOR INSERT
  WITH CHECK (app_is_platform_admin());

CREATE POLICY schools_update_policy ON schools
  FOR UPDATE
  USING (app_is_platform_admin())
  WITH CHECK (app_is_platform_admin());

CREATE POLICY schools_delete_policy ON schools
  FOR DELETE
  USING (app_is_platform_admin());

-- Users: school isolation; PLATFORM_ADMIN rows only visible to PLATFORM_ADMIN
CREATE POLICY users_isolation_policy ON users
  FOR ALL
  USING (
    app_is_platform_admin()
    OR (school_id IS NOT NULL AND school_id = app_current_school_id())
  )
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id IS NOT NULL
      AND school_id = app_current_school_id()
      AND role <> 'PLATFORM_ADMIN'
    )
  );

-- Students
CREATE POLICY students_isolation_policy ON students
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

-- Guardian-Student Links: school isolation + parent self-scope ("Visibility Without Exposure")
CREATE POLICY guardian_links_select_policy ON guardian_student_links
  FOR SELECT
  USING (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY guardian_links_write_policy ON guardian_student_links
  FOR INSERT
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id = app_current_school_id()
      AND app_current_role() IN ('SCHOOL_ADMIN', 'PARENT')
      AND (app_current_role() <> 'PARENT' OR guardian_user_id = app_current_user_id())
    )
  );

CREATE POLICY guardian_links_update_policy ON guardian_student_links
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

CREATE POLICY guardian_links_delete_policy ON guardian_student_links
  FOR DELETE
  USING (
    app_is_platform_admin()
    OR (school_id = app_current_school_id() AND app_current_role() = 'SCHOOL_ADMIN')
  );

-- Operational Fleet, Route, Trip & Telemetry Tables
CREATE POLICY buses_isolation_policy ON buses
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY routes_isolation_policy ON routes
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY route_stops_isolation_policy ON route_stops
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY trips_isolation_policy ON trips
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY trip_student_assignments_isolation_policy ON trip_student_assignments
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY telemetry_points_isolation_policy ON telemetry_points
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY telemetry_route_metrics_daily_isolation_policy ON telemetry_route_metrics_daily
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

CREATE POLICY boarding_events_isolation_policy ON boarding_events
  FOR ALL
  USING (app_is_platform_admin() OR school_id = app_current_school_id())
  WITH CHECK (app_is_platform_admin() OR school_id = app_current_school_id());

-- Audit Logs: read allowed for PLATFORM_ADMIN or SCHOOL_ADMIN of same school; append-only inserts
CREATE POLICY audit_logs_select_policy ON audit_logs
  FOR SELECT
  USING (
    app_is_platform_admin()
    OR (
      school_id IS NOT NULL
      AND school_id = app_current_school_id()
      AND app_current_role() = 'SCHOOL_ADMIN'
    )
  );

CREATE POLICY audit_logs_insert_policy ON audit_logs
  FOR INSERT
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id IS NOT NULL
      AND school_id = app_current_school_id()
      AND actor_role <> 'PLATFORM_ADMIN'
    )
  );

-- Down Migration
DROP POLICY IF EXISTS audit_logs_insert_policy ON audit_logs;
DROP POLICY IF EXISTS audit_logs_select_policy ON audit_logs;
DROP POLICY IF EXISTS boarding_events_isolation_policy ON boarding_events;
DROP POLICY IF EXISTS telemetry_route_metrics_daily_isolation_policy ON telemetry_route_metrics_daily;
DROP POLICY IF EXISTS telemetry_points_isolation_policy ON telemetry_points;
DROP POLICY IF EXISTS trip_student_assignments_isolation_policy ON trip_student_assignments;
DROP POLICY IF EXISTS trips_isolation_policy ON trips;
DROP POLICY IF EXISTS route_stops_isolation_policy ON route_stops;
DROP POLICY IF EXISTS routes_isolation_policy ON routes;
DROP POLICY IF EXISTS buses_isolation_policy ON buses;
DROP POLICY IF EXISTS guardian_links_delete_policy ON guardian_student_links;
DROP POLICY IF EXISTS guardian_links_update_policy ON guardian_student_links;
DROP POLICY IF EXISTS guardian_links_write_policy ON guardian_student_links;
DROP POLICY IF EXISTS guardian_links_select_policy ON guardian_student_links;
DROP POLICY IF EXISTS students_isolation_policy ON students;
DROP POLICY IF EXISTS users_isolation_policy ON users;
DROP POLICY IF EXISTS schools_delete_policy ON schools;
DROP POLICY IF EXISTS schools_update_policy ON schools;
DROP POLICY IF EXISTS schools_insert_policy ON schools;
DROP POLICY IF EXISTS schools_select_policy ON schools;

ALTER TABLE audit_logs DISABLE ROW LEVEL SECURITY;
ALTER TABLE boarding_events DISABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry_route_metrics_daily DISABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry_points DISABLE ROW LEVEL SECURITY;
ALTER TABLE trip_student_assignments DISABLE ROW LEVEL SECURITY;
ALTER TABLE trips DISABLE ROW LEVEL SECURITY;
ALTER TABLE route_stops DISABLE ROW LEVEL SECURITY;
ALTER TABLE routes DISABLE ROW LEVEL SECURITY;
ALTER TABLE buses DISABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_student_links DISABLE ROW LEVEL SECURITY;
ALTER TABLE students DISABLE ROW LEVEL SECURITY;
ALTER TABLE users DISABLE ROW LEVEL SECURITY;
ALTER TABLE schools DISABLE ROW LEVEL SECURITY;

DROP FUNCTION IF EXISTS app_is_platform_admin();
DROP FUNCTION IF EXISTS app_current_user_id();
DROP FUNCTION IF EXISTS app_current_role();
DROP FUNCTION IF EXISTS app_current_school_id();
