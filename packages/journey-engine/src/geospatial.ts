import { type Coordinates, type StopEtaEstimate, StopEtaEstimateSchema } from '@repo/types';

/**
 * Mean WGS84 spherical Earth radius in meters (matches `@turf/helpers` `earthRadius`).
 */
export const EARTH_RADIUS_METERS = 6_371_008.8;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

/**
 * Turf-compatible WGS84 spherical Haversine distance in meters between two `(lat, lng)` coordinates.
 */
export function haversineDistanceMeters(a: Coordinates, b: Coordinates): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface SegmentProjection {
  readonly distanceMeters: number;
  readonly fraction: number;
  readonly closestPoint: Coordinates;
  readonly segmentLengthMeters: number;
}

/**
 * Projects `point` onto geodesic segment `[segStart, segEnd]` using local equirectangular tangent plane
 * followed by exact Haversine distance to the clamped projection point (sub-meter accuracy for urban routes).
 */
export function pointToSegmentDistanceMeters(
  point: Coordinates,
  segStart: Coordinates,
  segEnd: Coordinates,
): SegmentProjection {
  const segmentLengthMeters = haversineDistanceMeters(segStart, segEnd);
  if (segmentLengthMeters < 0.01) {
    return {
      distanceMeters: haversineDistanceMeters(point, segStart),
      fraction: 0,
      closestPoint: segStart,
      segmentLengthMeters: 0,
    };
  }

  const cosMeanLat = Math.cos(toRad((segStart.lat + segEnd.lat + point.lat) / 3));
  const dx = (segEnd.lng - segStart.lng) * cosMeanLat;
  const dy = segEnd.lat - segStart.lat;
  const px = (point.lng - segStart.lng) * cosMeanLat;
  const py = point.lat - segStart.lat;

  const normSq = dx * dx + dy * dy;
  const rawFraction = normSq > 0 ? (px * dx + py * dy) / normSq : 0;
  const fraction = Math.min(1, Math.max(0, rawFraction));

  const closestPoint: Coordinates = {
    lat: segStart.lat + (segEnd.lat - segStart.lat) * fraction,
    lng: segStart.lng + (segEnd.lng - segStart.lng) * fraction,
  };

  return {
    distanceMeters: haversineDistanceMeters(point, closestPoint),
    fraction,
    closestPoint,
    segmentLengthMeters,
  };
}

export interface PolylineProjection {
  readonly distanceMeters: number;
  readonly nearestSegmentIndex: number;
  readonly progressMeters: number;
  readonly totalLengthMeters: number;
  readonly closestPoint: Coordinates;
}

/**
 * Turf-compatible point-to-line distance and cumulative along-corridor progress in meters.
 */
export function pointToPolylineDistanceMeters(
  point: Coordinates,
  polyline: readonly Coordinates[],
): PolylineProjection {
  if (polyline.length === 0) {
    return {
      distanceMeters: 0,
      nearestSegmentIndex: 0,
      progressMeters: 0,
      totalLengthMeters: 0,
      closestPoint: point,
    };
  }

  const firstPt = polyline[0] ?? point;
  if (polyline.length === 1) {
    return {
      distanceMeters: haversineDistanceMeters(point, firstPt),
      nearestSegmentIndex: 0,
      progressMeters: 0,
      totalLengthMeters: 0,
      closestPoint: firstPt,
    };
  }

  let bestDistance = Number.POSITIVE_INFINITY;
  let bestSegIdx = 0;
  let bestProgress = 0;
  let bestPoint: Coordinates = firstPt;
  let cumulativeBeforeSeg = 0;

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];
    if (!a || !b) continue;

    const proj = pointToSegmentDistanceMeters(point, a, b);
    if (proj.distanceMeters < bestDistance) {
      bestDistance = proj.distanceMeters;
      bestSegIdx = i;
      bestProgress = cumulativeBeforeSeg + proj.segmentLengthMeters * proj.fraction;
      bestPoint = proj.closestPoint;
    }
    cumulativeBeforeSeg += proj.segmentLengthMeters;
  }

  return {
    distanceMeters: roundTo(bestDistance, 2),
    nearestSegmentIndex: bestSegIdx,
    progressMeters: roundTo(bestProgress, 2),
    totalLengthMeters: roundTo(cumulativeBeforeSeg, 2),
    closestPoint: bestPoint,
  };
}

export interface RouteStopDefinition {
  readonly stopId: string;
  readonly stopName: string;
  readonly sequenceOrder: number;
  readonly location: Coordinates;
  readonly enterRadiusMeters: number;
  readonly exitRadiusMeters?: number;
  readonly scheduledOffsetMinutes: number;
  readonly isSchoolTerminal: boolean;
}

/**
 * Computes remaining travel distance along the route polyline when on/near corridor,
 * falling back to urban road-factor Haversine distance when off-corridor.
 */
export function computeRemainingRouteDistanceMeters(
  busLocation: Coordinates,
  stopLocation: Coordinates,
  corridorPolyline: readonly Coordinates[],
): number {
  const directMeters = haversineDistanceMeters(busLocation, stopLocation);
  if (corridorPolyline.length < 2) {
    return roundTo(directMeters, 1);
  }

  const busProj = pointToPolylineDistanceMeters(busLocation, corridorPolyline);
  const stopProj = pointToPolylineDistanceMeters(stopLocation, corridorPolyline);

  if (busProj.distanceMeters <= 1200 && stopProj.progressMeters >= busProj.progressMeters - 25) {
    const alongRemaining = Math.max(0, stopProj.progressMeters - busProj.progressMeters);
    return roundTo(Math.max(directMeters, alongRemaining + busProj.distanceMeters), 1);
  }

  return roundTo(directMeters * 1.15, 1);
}

/**
 * Computes integer ETA in minutes from remaining distance and current speed,
 * blending with a conservative urban school-bus speed when momentarily stopped at intersections.
 */
export function calculateEtaMinutes(
  distanceMeters: number,
  currentSpeedKmh: number,
  defaultUrbanSpeedKmh = 28,
): number {
  if (distanceMeters <= 40) {
    return 0;
  }
  const usableSpeed =
    currentSpeedKmh >= 6
      ? Math.min(90, Math.max(15, currentSpeedKmh))
      : Math.min(90, Math.max(15, defaultUrbanSpeedKmh));
  const rawMinutes = (distanceMeters / 1000 / usableSpeed) * 60;
  return Math.min(240, Math.max(1, Math.ceil(rawMinutes)));
}

export function computeUpcomingStopEtas(params: {
  readonly busLocation: Coordinates;
  readonly currentSpeedKmh: number;
  readonly nowMs: number;
  readonly scheduledDepartureMs: number;
  readonly corridorPolyline: readonly Coordinates[];
  readonly stops: readonly RouteStopDefinition[];
  readonly completedStopIds: ReadonlySet<string>;
  readonly stopDistanceOverridesMeters?: ReadonlyMap<string, number>;
}): StopEtaEstimate[] {
  const ordered = [...params.stops]
    .filter((s) => !params.completedStopIds.has(s.stopId))
    .sort((a, b) => a.sequenceOrder - b.sequenceOrder);

  return ordered.map((stop) => {
    const directOverride = params.stopDistanceOverridesMeters?.get(stop.stopId);
    const remainingMeters =
      directOverride !== undefined && directOverride <= stop.enterRadiusMeters * 2
        ? roundTo(directOverride, 1)
        : computeRemainingRouteDistanceMeters(
            params.busLocation,
            stop.location,
            params.corridorPolyline,
          );

    const etaMinutes = calculateEtaMinutes(remainingMeters, params.currentSpeedKmh);
    const scheduledArrivalMs = params.scheduledDepartureMs + stop.scheduledOffsetMinutes * 60_000;
    const predictedArrivalMs = params.nowMs + etaMinutes * 60_000;
    const delayMinutes = Math.round((predictedArrivalMs - scheduledArrivalMs) / 60_000);

    return StopEtaEstimateSchema.parse({
      stopId: stop.stopId,
      stopName: stop.stopName,
      sequenceOrder: stop.sequenceOrder,
      isSchoolTerminal: stop.isSchoolTerminal,
      distanceMeters: remainingMeters,
      etaMinutes,
      scheduledArrivalAt: new Date(scheduledArrivalMs).toISOString(),
      delayMinutes: Math.min(600, Math.max(-180, delayMinutes)),
    });
  });
}
