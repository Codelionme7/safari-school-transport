import {
  type Pool,
  ensureTelemetryPartitions,
  withPlatformAdminContext,
  withTenantContext,
} from '@repo/db';
import {
  type JourneyRouteConfig,
  type JourneySnapshot,
  type JourneyStateMachine,
  PostgisGeospatialEvaluator,
  type RouteStopDefinition,
  type SpatialPointMetrics,
} from '@repo/journey-engine';
import type {
  Coordinates,
  JourneyDomainEvent,
  JourneyState,
  NormalizedTelemetryRecord,
} from '@repo/types';

export interface ActiveJourneyContext {
  readonly route: JourneyRouteConfig;
  readonly snapshot: JourneySnapshot;
  readonly spatialMetrics?: SpatialPointMetrics;
}

export interface JourneyRepository {
  init(): Promise<void>;
  loadJourneyForTelemetry(
    telemetry: NormalizedTelemetryRecord,
    stateMachine: JourneyStateMachine,
  ): Promise<ActiveJourneyContext | null>;
  saveJourneyEvaluation(params: {
    readonly snapshot: JourneySnapshot;
    readonly events: readonly JourneyDomainEvent[];
  }): Promise<JourneyDomainEvent[]>;
  listWatchdogCandidateSnapshots(cutoffIso: string): Promise<JourneySnapshot[]>;
}

function mapJourneyStateToTripStatus(
  state: JourneyState,
): 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' {
  if (state === 'SCHEDULED') return 'SCHEDULED';
  if (state === 'COMPLETED') return 'COMPLETED';
  if (state === 'CANCELLED') return 'CANCELLED';
  return 'IN_PROGRESS';
}

function parseGeoJsonLineString(rawJson: string | null): Coordinates[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as {
      type?: string;
      coordinates?: unknown;
    };
    if (parsed.type !== 'LineString' || !Array.isArray(parsed.coordinates)) {
      return [];
    }
    const coords: Coordinates[] = [];
    for (const pair of parsed.coordinates) {
      if (
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === 'number' &&
        typeof pair[1] === 'number'
      ) {
        coords.push({ lng: pair[0], lat: pair[1] });
      }
    }
    return coords;
  } catch {
    return [];
  }
}

/**
 * In-memory `JourneyRepository` implementation for unit tests.
 */
export class InMemoryJourneyRepository implements JourneyRepository {
  private readonly routesByTrip = new Map<string, JourneyRouteConfig>();
  private readonly snapshotsByTrip = new Map<string, JourneySnapshot>();
  private readonly tripIdByBus = new Map<string, string>();
  private readonly seenIdempotency = new Set<string>();

  public async init(): Promise<void> {}

  public seedTrip(route: JourneyRouteConfig, initialSnapshot: JourneySnapshot): void {
    this.routesByTrip.set(route.tripId, route);
    this.snapshotsByTrip.set(route.tripId, initialSnapshot);
    this.tripIdByBus.set(`${route.schoolId}:${route.busId}`, route.tripId);
  }

  public getSnapshot(tripId: string): JourneySnapshot | undefined {
    return this.snapshotsByTrip.get(tripId);
  }

  public async loadJourneyForTelemetry(
    telemetry: NormalizedTelemetryRecord,
    _stateMachine: JourneyStateMachine,
  ): Promise<ActiveJourneyContext | null> {
    const tripId =
      telemetry.tripId ?? this.tripIdByBus.get(`${telemetry.schoolId}:${telemetry.busId}`);
    if (!tripId) {
      return null;
    }
    const route = this.routesByTrip.get(tripId);
    const snapshot = this.snapshotsByTrip.get(tripId);
    if (!route || !snapshot || route.schoolId !== telemetry.schoolId) {
      return null;
    }
    if (snapshot.state === 'COMPLETED' || snapshot.state === 'CANCELLED') {
      return null;
    }
    return { route, snapshot };
  }

  public async saveJourneyEvaluation(params: {
    readonly snapshot: JourneySnapshot;
    readonly events: readonly JourneyDomainEvent[];
  }): Promise<JourneyDomainEvent[]> {
    this.snapshotsByTrip.set(params.snapshot.tripId, params.snapshot);
    const freshEvents: JourneyDomainEvent[] = [];
    for (const ev of params.events) {
      const key = `${ev.schoolId}:${ev.idempotencyKey}`;
      if (!this.seenIdempotency.has(key)) {
        this.seenIdempotency.add(key);
        freshEvents.push(ev);
      }
    }
    return freshEvents;
  }

  public async listWatchdogCandidateSnapshots(cutoffIso: string): Promise<JourneySnapshot[]> {
    const cutoffMs = Date.parse(cutoffIso);
    const out: JourneySnapshot[] = [];
    for (const snap of this.snapshotsByTrip.values()) {
      if (
        snap.state !== 'SCHEDULED' &&
        snap.state !== 'COMPLETED' &&
        snap.state !== 'CANCELLED' &&
        snap.state !== 'EXCEPTION_GPS_LOSS' &&
        snap.lastTelemetryAt !== null &&
        Date.parse(snap.lastTelemetryAt) <= cutoffMs
      ) {
        out.push(snap);
      }
    }
    return out;
  }
}

/**
 * Production PostgreSQL + PostGIS `JourneyRepository` enforcing tenant RLS isolation,
 * PostGIS `GEOGRAPHY(Point/LineString, 4326)` evaluation, telemetry persistence, and
 * `UNIQUE (school_id, idempotency_key)` domain-event deduplication.
 */
export class PostgresJourneyRepository implements JourneyRepository {
  private readonly postgisEvaluator: PostgisGeospatialEvaluator;

  constructor(private readonly pool: Pool) {
    this.postgisEvaluator = new PostgisGeospatialEvaluator(pool);
  }

  public async init(): Promise<void> {
    await ensureTelemetryPartitions(this.pool, { monthsBack: 1, monthsAhead: 2 });
  }

  public async loadJourneyForTelemetry(
    telemetry: NormalizedTelemetryRecord,
    stateMachine: JourneyStateMachine,
  ): Promise<ActiveJourneyContext | null> {
    const loaded = await withTenantContext(
      this.pool,
      { schoolId: telemetry.schoolId, role: 'SCHOOL_ADMIN' },
      async (client) => {
        const tripRes = await client.query<{
          trip_id: string;
          route_id: string;
          bus_id: string;
          scheduled_departure_at: Date | string;
          journey_state: JourneyState;
          state_snapshot: Record<string, unknown> | null;
          corridor_geojson: string | null;
          corridor_buffer_meters: string | number;
        }>(
          `SELECT
             t.id AS trip_id,
             t.route_id,
             t.bus_id,
             t.scheduled_departure_at,
             t.journey_state,
             t.state_snapshot,
             ST_AsGeoJSON(r.corridor_geog::geometry) AS corridor_geojson,
             r.corridor_buffer_meters
           FROM trips t
           JOIN routes r ON r.school_id = t.school_id AND r.id = t.route_id
           WHERE t.school_id = $1
             AND t.bus_id = $2
             AND ($3::uuid IS NULL OR t.id = $3::uuid)
             AND t.status IN ('SCHEDULED', 'IN_PROGRESS')
             AND t.journey_state NOT IN ('COMPLETED', 'CANCELLED')
           ORDER BY
             CASE WHEN t.status = 'IN_PROGRESS' THEN 0 ELSE 1 END,
             t.scheduled_departure_at ASC
           LIMIT 1`,
          [telemetry.schoolId, telemetry.busId, telemetry.tripId ?? null],
        );

        const tripRow = tripRes.rows[0];

        // Persist raw telemetry point into partitioned PostGIS telemetry_points table
        await client.query(
          `INSERT INTO telemetry_points (
             school_id, bus_id, trip_id, device_id, location,
             speed_kmh, heading_deg, ignition_on, battery_pct, battery_mv,
             accuracy_meters, door_state, panic_button_pressed, synthetic, seq, device_ts
           ) VALUES (
             $1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5::double precision, $6::double precision), 4326)::geography,
             $7, $8, $9, $10, $11,
             $12, $13, $14, $15, $16, $17
           )`,
          [
            telemetry.schoolId,
            telemetry.busId,
            tripRow?.trip_id ?? null,
            telemetry.deviceId,
            telemetry.lng,
            telemetry.lat,
            telemetry.speedKmh,
            telemetry.headingDeg,
            telemetry.ignitionOn,
            telemetry.batteryPct ?? null,
            telemetry.batteryMv,
            telemetry.accuracyMeters ?? null,
            telemetry.doorState,
            telemetry.panicButtonPressed,
            telemetry.synthetic,
            telemetry.seq,
            telemetry.deviceTs,
          ],
        );

        if (!tripRow) {
          return null;
        }

        const stopsRes = await client.query<{
          id: string;
          name: string;
          sequence_order: number;
          lat: string | number;
          lng: string | number;
          geofence_radius_meters: string | number;
          exit_radius_meters: string | number | null;
          scheduled_offset_minutes: number;
          is_school_terminal: boolean;
        }>(
          `SELECT
             id,
             name,
             sequence_order,
             ST_Y(location::geometry) AS lat,
             ST_X(location::geometry) AS lng,
             geofence_radius_meters,
             exit_radius_meters,
             scheduled_offset_minutes,
             is_school_terminal
           FROM route_stops
           WHERE school_id = $1 AND route_id = $2
           ORDER BY sequence_order ASC`,
          [telemetry.schoolId, tripRow.route_id],
        );

        const stops: RouteStopDefinition[] = stopsRes.rows.map((s, idx, arr) => ({
          stopId: s.id,
          stopName: s.name,
          sequenceOrder: Number(s.sequence_order),
          location: { lat: Number(s.lat), lng: Number(s.lng) },
          enterRadiusMeters: Number(s.geofence_radius_meters),
          ...(s.exit_radius_meters !== null
            ? { exitRadiusMeters: Number(s.exit_radius_meters) }
            : {}),
          scheduledOffsetMinutes: Number(s.scheduled_offset_minutes),
          isSchoolTerminal: Boolean(s.is_school_terminal) || idx === arr.length - 1,
        }));

        const scheduledIso =
          tripRow.scheduled_departure_at instanceof Date
            ? tripRow.scheduled_departure_at.toISOString()
            : new Date(tripRow.scheduled_departure_at).toISOString();

        const corridorPolyline = parseGeoJsonLineString(tripRow.corridor_geojson);
        const route: JourneyRouteConfig = {
          schoolId: telemetry.schoolId,
          tripId: tripRow.trip_id,
          routeId: tripRow.route_id,
          busId: tripRow.bus_id,
          scheduledDepartureAt: scheduledIso,
          corridorPolyline:
            corridorPolyline.length >= 2 ? corridorPolyline : stops.map((s) => s.location),
          corridorBufferMeters: Number(tripRow.corridor_buffer_meters),
          stops,
        };

        const rawSnap = tripRow.state_snapshot;
        const snapshot: JourneySnapshot =
          rawSnap && typeof rawSnap['tripId'] === 'string'
            ? (rawSnap as unknown as JourneySnapshot)
            : stateMachine.createInitialSnapshot(route);

        return { route, snapshot };
      },
    );

    if (!loaded) {
      return null;
    }

    const spatialMetrics = await this.postgisEvaluator.evaluatePointForRoute({
      schoolId: telemetry.schoolId,
      routeId: loaded.route.routeId,
      location: { lat: telemetry.lat, lng: telemetry.lng },
    });

    return {
      route: loaded.route,
      snapshot: loaded.snapshot,
      spatialMetrics,
    };
  }

  public async saveJourneyEvaluation(params: {
    readonly snapshot: JourneySnapshot;
    readonly events: readonly JourneyDomainEvent[];
  }): Promise<JourneyDomainEvent[]> {
    const snap = params.snapshot;
    const tripStatus = mapJourneyStateToTripStatus(snap.state);
    const currentStop = snap.stopStates[snap.currentStopIndex];

    return withTenantContext(
      this.pool,
      { schoolId: snap.schoolId, role: 'SCHOOL_ADMIN' },
      async (client) => {
        await client.query(
          `UPDATE trips
           SET
             journey_state = $3::varchar,
             status = $4::varchar,
             current_stop_id = $5::uuid,
             last_telemetry_at = COALESCE($6::timestamptz, last_telemetry_at),
             actual_departure_at = CASE
               WHEN $4::varchar = 'IN_PROGRESS' AND actual_departure_at IS NULL THEN COALESCE($6::timestamptz, now())
               ELSE actual_departure_at
             END,
             completed_at = CASE
               WHEN $4::varchar = 'COMPLETED' AND completed_at IS NULL THEN COALESCE($6::timestamptz, now())
               ELSE completed_at
             END,
             state_snapshot = $7::jsonb,
             updated_at = now()
           WHERE school_id = $1::uuid AND id = $2::uuid`,
          [
            snap.schoolId,
            snap.tripId,
            snap.state,
            tripStatus,
            currentStop?.stopId ?? null,
            snap.lastTelemetryAt,
            JSON.stringify(snap),
          ],
        );

        const newlyInsertedEvents: JourneyDomainEvent[] = [];
        for (const ev of params.events) {
          const ins = await client.query<{ id: string }>(
            `INSERT INTO journey_domain_events (
               id, school_id, trip_id, route_id, bus_id, stop_id,
               event_type, idempotency_key, previous_state, current_state,
               payload, occurred_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11::jsonb, $12
             )
             ON CONFLICT (school_id, idempotency_key) DO NOTHING
             RETURNING id`,
            [
              ev.eventId,
              ev.schoolId,
              ev.tripId,
              ev.routeId,
              ev.busId,
              ev.stopId ?? null,
              ev.eventType,
              ev.idempotencyKey,
              ev.previousState,
              ev.currentState,
              JSON.stringify(ev),
              ev.occurredAt,
            ],
          );

          if ((ins.rowCount ?? 0) > 0) {
            newlyInsertedEvents.push(ev);
          }
        }

        return newlyInsertedEvents;
      },
    );
  }

  public async listWatchdogCandidateSnapshots(cutoffIso: string): Promise<JourneySnapshot[]> {
    const overdueTargets = await withPlatformAdminContext(this.pool, {}, async (client) => {
      const res = await client.query<{
        school_id: string;
        state_snapshot: Record<string, unknown>;
      }>(
        `SELECT school_id, state_snapshot
         FROM trips
         WHERE status = 'IN_PROGRESS'
           AND journey_state NOT IN ('SCHEDULED', 'COMPLETED', 'CANCELLED', 'EXCEPTION_GPS_LOSS')
           AND last_telemetry_at IS NOT NULL
           AND last_telemetry_at <= $1::timestamptz`,
        [cutoffIso],
      );
      return res.rows;
    });

    const snapshots: JourneySnapshot[] = [];
    for (const row of overdueTargets) {
      if (row.state_snapshot && typeof row.state_snapshot['tripId'] === 'string') {
        snapshots.push(row.state_snapshot as unknown as JourneySnapshot);
      }
    }
    return snapshots;
  }
}
