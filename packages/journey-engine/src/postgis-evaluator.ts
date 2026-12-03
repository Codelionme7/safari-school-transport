import { withTenantContext } from '@repo/db';
import type { Coordinates } from '@repo/types';
import type { Pool } from 'pg';

export interface SpatialPointMetrics {
  readonly corridorDistanceMeters: number;
  readonly stopDistancesMeters: ReadonlyMap<string, number>;
}

/**
 * Evaluates exact WGS84 spheroid distances in PostgreSQL + PostGIS (`GEOGRAPHY(Point/LineString, 4326)`)
 * inside an RLS-enforced tenant transaction.
 */
export class PostgisGeospatialEvaluator {
  constructor(private readonly pool: Pool) {}

  public async evaluatePointForRoute(params: {
    readonly schoolId: string;
    readonly routeId: string;
    readonly location: Coordinates;
  }): Promise<SpatialPointMetrics> {
    return withTenantContext(
      this.pool,
      { schoolId: params.schoolId, role: 'SCHOOL_ADMIN' },
      async (client) => {
        const stopRes = await client.query<{
          stop_id: string;
          distance_meters: string | number;
        }>(
          `SELECT
             rs.id AS stop_id,
             ST_Distance(
               rs.location,
               ST_SetSRID(ST_MakePoint($3::double precision, $4::double precision), 4326)::geography
             ) AS distance_meters
           FROM route_stops rs
           WHERE rs.school_id = $1::uuid AND rs.route_id = $2::uuid
           ORDER BY rs.sequence_order ASC`,
          [params.schoolId, params.routeId, params.location.lng, params.location.lat],
        );

        const stopDistancesMeters = new Map<string, number>();
        for (const row of stopRes.rows) {
          stopDistancesMeters.set(row.stop_id, Number(row.distance_meters));
        }

        const corridorRes = await client.query<{
          corridor_distance_meters: string | number | null;
        }>(
          `WITH ordered_stops AS (
             SELECT rs.location::geometry AS geom
             FROM route_stops rs
             WHERE rs.school_id = $1::uuid AND rs.route_id = $2::uuid
             ORDER BY rs.sequence_order ASC
           ),
           derived_line AS (
             SELECT
               CASE
                 WHEN COUNT(*) >= 2 THEN ST_MakeLine(ARRAY_AGG(geom))::geography
                 WHEN COUNT(*) = 1 THEN (ARRAY_AGG(geom))[1]::geography
                 ELSE NULL
               END AS fallback_geog
             FROM ordered_stops
           )
           SELECT
             ST_Distance(
               COALESCE(r.corridor_geog, dl.fallback_geog),
               ST_SetSRID(ST_MakePoint($3::double precision, $4::double precision), 4326)::geography
             ) AS corridor_distance_meters
           FROM routes r
           CROSS JOIN derived_line dl
           WHERE r.school_id = $1::uuid AND r.id = $2::uuid
           LIMIT 1`,
          [params.schoolId, params.routeId, params.location.lng, params.location.lat],
        );

        const rawCorridorDist = corridorRes.rows[0]?.corridor_distance_meters;
        const corridorDistanceMeters =
          rawCorridorDist !== null && rawCorridorDist !== undefined ? Number(rawCorridorDist) : 0;

        return {
          corridorDistanceMeters: Math.round(corridorDistanceMeters * 100) / 100,
          stopDistancesMeters,
        };
      },
    );
  }
}
