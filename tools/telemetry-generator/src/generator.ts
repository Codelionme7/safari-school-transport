import {
  DEFAULT_MQTT_TOPIC_PREFIX,
  type DoorState,
  TelemetryEventSchema,
  type TelemetryEvent,
  UuidSchema,
  buildTelemetryTopic,
} from '@repo/types';
import { SYNTHETIC_ROUTES, type SyntheticRoute } from './routes.js';

export type AnomalyKind =
  | 'overspeed'
  | 'panic_button'
  | 'door_open_in_motion'
  | 'route_deviation';

export interface GeneratedTelemetryFrame {
  readonly topic: string;
  readonly event: TelemetryEvent;
  readonly anomalyInjected: AnomalyKind | null;
}

export interface FleetSimulatorOptions {
  readonly busCount?: number;
  readonly tenantId?: string;
  readonly topicPrefix?: string;
  readonly seed?: number;
  readonly anomalyRate?: number;
  readonly intervalMs?: number;
}

interface SimulatedBusState {
  readonly busId: string;
  readonly deviceId: string;
  readonly tripId: string;
  readonly route: SyntheticRoute;
  segmentIndex: number;
  segmentProgress: number;
  odometerKm: number;
  batteryPct: number;
  fuelPct: number;
  seatOccupancyCount: number;
}

const DEFAULT_SYNTHETIC_TENANT_ID = '00000000-0000-4000-8000-000000000001';
const ANOMALY_KINDS: readonly AnomalyKind[] = [
  'overspeed',
  'panic_button',
  'door_open_in_motion',
  'route_deviation',
];

/**
 * Deterministic 32-bit PRNG (Mulberry32) so simulations are repeatable across test runs.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a deterministic RFC-4122 v4 UUID from the provided PRNG.
 */
export function generateDeterministicUuid(nextRandom: () => number): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Math.floor(nextRandom() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDegrees(rad: number): number {
  return (rad * 180) / Math.PI;
}

export function calculateHaversineKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const earthRadiusKm = 6371;
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function calculateBearingDeg(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);
  const dLng = toRadians(to.lng - from.lng);

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const bearing = (toDegrees(Math.atan2(y, x)) + 360) % 360;
  return Number(bearing.toFixed(2));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Generates strictly validated synthetic school-bus telemetry frames with optional anomaly injection.
 */
export class SyntheticFleetSimulator {
  public readonly tenantId: string;
  public readonly topicPrefix: string;
  public readonly anomalyRate: number;
  public readonly intervalMs: number;
  private readonly nextRandom: () => number;
  private readonly buses: SimulatedBusState[];

  constructor(options: FleetSimulatorOptions = {}) {
    const busCount = options.busCount ?? 3;
    if (!Number.isInteger(busCount) || busCount < 1 || busCount > 200) {
      throw new RangeError('busCount must be an integer between 1 and 200');
    }

    const anomalyRate = options.anomalyRate ?? 0.05;
    if (!Number.isFinite(anomalyRate) || anomalyRate < 0 || anomalyRate > 1) {
      throw new RangeError('anomalyRate must be between 0 and 1');
    }

    this.tenantId = UuidSchema.parse(options.tenantId ?? DEFAULT_SYNTHETIC_TENANT_ID);
    this.topicPrefix = options.topicPrefix ?? DEFAULT_MQTT_TOPIC_PREFIX;
    this.anomalyRate = anomalyRate;
    this.intervalMs = options.intervalMs ?? 1000;
    this.nextRandom = createSeededRng(options.seed ?? 42);

    this.buses = Array.from({ length: busCount }, (_, idx) => {
      const route = SYNTHETIC_ROUTES[idx % SYNTHETIC_ROUTES.length];
      if (!route) {
        throw new Error('No synthetic routes configured');
      }
      return {
        busId: generateDeterministicUuid(this.nextRandom),
        deviceId: generateDeterministicUuid(this.nextRandom),
        tripId: generateDeterministicUuid(this.nextRandom),
        route,
        segmentIndex: idx % route.waypoints.length,
        segmentProgress: roundTo(this.nextRandom() * 0.5, 3),
        odometerKm: roundTo(12000 + this.nextRandom() * 40000, 2),
        batteryPct: roundTo(80 + this.nextRandom() * 20, 1),
        fuelPct: roundTo(55 + this.nextRandom() * 40, 1),
        seatOccupancyCount: Math.floor(12 + this.nextRandom() * 24),
      };
    });
  }

  public getBusCount(): number {
    return this.buses.length;
  }

  public nextTick(timestamp: Date = new Date()): GeneratedTelemetryFrame[] {
    const recordedAt = timestamp.toISOString();

    return this.buses.map((bus) => {
      const waypoints = bus.route.waypoints;
      const currentWp = waypoints[bus.segmentIndex];
      const nextWp = waypoints[(bus.segmentIndex + 1) % waypoints.length];
      if (!currentWp || !nextWp) {
        throw new Error(`Invalid route waypoints for route ${bus.route.routeId}`);
      }

      const segmentDistanceKm = Math.max(0.05, calculateHaversineKm(currentWp, nextWp));
      const baseSpeedKmh = roundTo(28 + this.nextRandom() * 24, 1);
      const stepKm = (baseSpeedKmh * (this.intervalMs / 1000)) / 3600;
      const progressDelta = Math.max(0.05, stepKm / segmentDistanceKm);

      bus.segmentProgress += progressDelta;
      if (bus.segmentProgress >= 1) {
        bus.segmentProgress -= 1;
        bus.segmentIndex = (bus.segmentIndex + 1) % waypoints.length;
      }

      const activeStart = waypoints[bus.segmentIndex] ?? currentWp;
      const activeEnd = waypoints[(bus.segmentIndex + 1) % waypoints.length] ?? nextWp;

      let lat = activeStart.lat + (activeEnd.lat - activeStart.lat) * bus.segmentProgress;
      let lng = activeStart.lng + (activeEnd.lng - activeStart.lng) * bus.segmentProgress;
      let speedKmh = baseSpeedKmh;
      let doorState: DoorState = bus.segmentProgress < 0.06 ? 'open' : 'closed';
      if (doorState === 'open') {
        speedKmh = 0;
      }
      let panicButtonPressed = false;
      let anomalyInjected: AnomalyKind | null = null;

      if (this.anomalyRate > 0 && this.nextRandom() < this.anomalyRate) {
        const anomalyIdx = Math.floor(this.nextRandom() * ANOMALY_KINDS.length);
        anomalyInjected = ANOMALY_KINDS[anomalyIdx] ?? 'overspeed';

        switch (anomalyInjected) {
          case 'overspeed':
            speedKmh = roundTo(105 + this.nextRandom() * 35, 1);
            doorState = 'closed';
            break;
          case 'panic_button':
            panicButtonPressed = true;
            break;
          case 'door_open_in_motion':
            speedKmh = roundTo(32 + this.nextRandom() * 18, 1);
            doorState = 'open';
            break;
          case 'route_deviation':
            lat += 0.015;
            lng -= 0.015;
            speedKmh = roundTo(40 + this.nextRandom() * 15, 1);
            doorState = 'closed';
            break;
        }
      }

      const headingDeg = calculateBearingDeg(activeStart, activeEnd);
      bus.odometerKm = roundTo(bus.odometerKm + (speedKmh * (this.intervalMs / 1000)) / 3600, 3);
      bus.fuelPct = Math.max(5, roundTo(bus.fuelPct - 0.01, 2));

      const event = TelemetryEventSchema.parse({
        schemaVersion: '1.0',
        eventId: generateDeterministicUuid(this.nextRandom),
        tenantId: this.tenantId,
        busId: bus.busId,
        deviceId: bus.deviceId,
        tripId: bus.tripId,
        recordedAt,
        location: {
          lat: roundTo(lat, 6),
          lng: roundTo(lng, 6),
          altitudeMeters: roundTo(1650 + this.nextRandom() * 30, 1),
          accuracyMeters: roundTo(2 + this.nextRandom() * 4, 1),
        },
        speedKmh,
        headingDeg,
        ignitionOn: true,
        odometerKm: bus.odometerKm,
        batteryPct: bus.batteryPct,
        fuelPct: bus.fuelPct,
        doorState,
        panicButtonPressed,
        seatOccupancyCount: bus.seatOccupancyCount,
        synthetic: true,
      });

      const topic = buildTelemetryTopic(this.tenantId, bus.busId, this.topicPrefix);
      return { topic, event, anomalyInjected };
    });
  }
}
