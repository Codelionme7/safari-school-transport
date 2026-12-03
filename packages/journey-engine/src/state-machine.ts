import { randomUUID } from 'node:crypto';
import { InvalidStateTransitionError } from '@repo/errors';
import {
  type Coordinates,
  type JourneyDomainEvent,
  JourneyDomainEventSchema,
  type JourneyDomainEventType,
  type JourneyState,
  type NormalizedTelemetryRecord,
  type StopEtaEstimate,
} from '@repo/types';
import {
  type RouteStopDefinition,
  computeUpcomingStopEtas,
  haversineDistanceMeters,
  pointToPolylineDistanceMeters,
} from './geospatial.js';
import {
  type CorridorDeviationSnapshot,
  type StopGeofenceSnapshot,
  createInitialCorridorSnapshot,
  createInitialStopGeofenceSnapshot,
  evaluateCorridorDeviation,
  evaluateStopGeofenceHysteresis,
} from './hysteresis.js';
import type { SpatialPointMetrics } from './postgis-evaluator.js';

/**
 * Explicit allowed directed transitions for the deterministic Journey State Machine.
 * `COMPLETED` and `CANCELLED` are strictly terminal absorbing states.
 */
export const ALLOWED_JOURNEY_TRANSITIONS: Readonly<
  Record<JourneyState, ReadonlySet<JourneyState>>
> = {
  SCHEDULED: new Set<JourneyState>([
    'EN_ROUTE_PICKUP',
    'EN_ROUTE_SCHOOL',
    'EXCEPTION_DELAY',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  EN_ROUTE_PICKUP: new Set<JourneyState>([
    'APPROACHING_STOP',
    'AT_STOP',
    'EN_ROUTE_SCHOOL',
    'EXCEPTION_DELAY',
    'EXCEPTION_DEVIATION',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  APPROACHING_STOP: new Set<JourneyState>([
    'AT_STOP',
    'EN_ROUTE_PICKUP',
    'EN_ROUTE_SCHOOL',
    'COMPLETED',
    'EXCEPTION_DELAY',
    'EXCEPTION_DEVIATION',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  AT_STOP: new Set<JourneyState>([
    'BOARDING_WINDOW',
    'EN_ROUTE_PICKUP',
    'EN_ROUTE_SCHOOL',
    'COMPLETED',
    'EXCEPTION_DELAY',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  BOARDING_WINDOW: new Set<JourneyState>([
    'AT_STOP',
    'EN_ROUTE_PICKUP',
    'EN_ROUTE_SCHOOL',
    'COMPLETED',
    'EXCEPTION_DELAY',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  EN_ROUTE_SCHOOL: new Set<JourneyState>([
    'APPROACHING_STOP',
    'AT_STOP',
    'COMPLETED',
    'EXCEPTION_DELAY',
    'EXCEPTION_DEVIATION',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  EXCEPTION_DELAY: new Set<JourneyState>([
    'EN_ROUTE_PICKUP',
    'APPROACHING_STOP',
    'AT_STOP',
    'BOARDING_WINDOW',
    'EN_ROUTE_SCHOOL',
    'COMPLETED',
    'EXCEPTION_DEVIATION',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  EXCEPTION_DEVIATION: new Set<JourneyState>([
    'EN_ROUTE_PICKUP',
    'APPROACHING_STOP',
    'AT_STOP',
    'EN_ROUTE_SCHOOL',
    'EXCEPTION_DELAY',
    'EXCEPTION_GPS_LOSS',
    'CANCELLED',
  ]),
  EXCEPTION_GPS_LOSS: new Set<JourneyState>([
    'SCHEDULED',
    'EN_ROUTE_PICKUP',
    'APPROACHING_STOP',
    'AT_STOP',
    'BOARDING_WINDOW',
    'EN_ROUTE_SCHOOL',
    'EXCEPTION_DELAY',
    'EXCEPTION_DEVIATION',
    'COMPLETED',
    'CANCELLED',
  ]),
  COMPLETED: new Set<JourneyState>([]),
  CANCELLED: new Set<JourneyState>([]),
};

export function canTransitionJourneyState(from: JourneyState, to: JourneyState): boolean {
  if (from === to) {
    return true;
  }
  return ALLOWED_JOURNEY_TRANSITIONS[from].has(to);
}

export function validateJourneyTransition(
  from: JourneyState,
  to: JourneyState,
): { readonly ok: true } | { readonly ok: false; readonly error: InvalidStateTransitionError } {
  if (canTransitionJourneyState(from, to)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: new InvalidStateTransitionError(
      from,
      to,
      `Transition ${from} -> ${to} is forbidden by Journey State Machine invariants`,
    ),
  };
}

export function assertValidJourneyTransition(from: JourneyState, to: JourneyState): void {
  const check = validateJourneyTransition(from, to);
  if (!check.ok) {
    throw check.error;
  }
}

export interface JourneyRouteConfig {
  readonly schoolId: string;
  readonly tripId: string;
  readonly routeId: string;
  readonly busId: string;
  readonly scheduledDepartureAt: string;
  readonly corridorPolyline: readonly Coordinates[];
  readonly corridorBufferMeters?: number;
  readonly stops: readonly RouteStopDefinition[];
}

export interface JourneyEngineThresholds {
  readonly corridorBufferMeters: number;
  readonly deviationConsecutivePoints: number;
  readonly approachingRadiusMeters: number;
  readonly hysteresisExitFactor: number;
  readonly stopMinDwellSeconds: number;
  readonly delayThresholdMinutes: number;
  readonly gpsLossTimeoutSeconds: number;
  readonly exitConfirmPoints?: number;
}

export const DEFAULT_JOURNEY_THRESHOLDS: JourneyEngineThresholds = {
  corridorBufferMeters: 250,
  deviationConsecutivePoints: 3,
  approachingRadiusMeters: 600,
  hysteresisExitFactor: 1.35,
  stopMinDwellSeconds: 10,
  delayThresholdMinutes: 10,
  gpsLossTimeoutSeconds: 90,
  exitConfirmPoints: 2,
};

export interface JourneySnapshot {
  readonly schoolId: string;
  readonly tripId: string;
  readonly routeId: string;
  readonly busId: string;
  readonly scheduledDepartureAt: string;
  readonly state: JourneyState;
  readonly lastNominalState: JourneyState;
  readonly currentStopIndex: number;
  readonly stopStates: readonly StopGeofenceSnapshot[];
  readonly corridor: CorridorDeviationSnapshot;
  readonly isDelayed: boolean;
  readonly delayEpisode: number;
  readonly gpsLossEpisode: number;
  readonly startedEmitted: boolean;
  readonly enRouteSchoolEmitted: boolean;
  readonly completedEmitted: boolean;
  readonly lastTelemetryAt: string | null;
  readonly lastLocation: Coordinates | null;
  readonly upcomingEtas: readonly StopEtaEstimate[];
}

export interface JourneyEvaluationResult {
  readonly snapshot: JourneySnapshot;
  readonly events: readonly JourneyDomainEvent[];
  readonly rejectedTransitions: readonly InvalidStateTransitionError[];
}

function isNominalState(state: JourneyState): boolean {
  return (
    state === 'EN_ROUTE_PICKUP' ||
    state === 'APPROACHING_STOP' ||
    state === 'AT_STOP' ||
    state === 'BOARDING_WINDOW' ||
    state === 'EN_ROUTE_SCHOOL'
  );
}

/**
 * Deterministic Journey State Machine driving stop visits, hysteresis geofencing,
 * corridor deviation confirmation, ETA/delay tracking, and GPS signal-loss recovery.
 */
export class JourneyStateMachine {
  private readonly thresholds: JourneyEngineThresholds;

  constructor(thresholds: Partial<JourneyEngineThresholds> = {}) {
    this.thresholds = {
      ...DEFAULT_JOURNEY_THRESHOLDS,
      ...thresholds,
    };
  }

  public createInitialSnapshot(route: JourneyRouteConfig): JourneySnapshot {
    const orderedStops = [...route.stops].sort((a, b) => a.sequenceOrder - b.sequenceOrder);
    return {
      schoolId: route.schoolId,
      tripId: route.tripId,
      routeId: route.routeId,
      busId: route.busId,
      scheduledDepartureAt: route.scheduledDepartureAt,
      state: 'SCHEDULED',
      lastNominalState: 'EN_ROUTE_PICKUP',
      currentStopIndex: 0,
      stopStates: orderedStops.map((s) => createInitialStopGeofenceSnapshot(s.stopId)),
      corridor: createInitialCorridorSnapshot(),
      isDelayed: false,
      delayEpisode: 0,
      gpsLossEpisode: 0,
      startedEmitted: false,
      enRouteSchoolEmitted: false,
      completedEmitted: false,
      lastTelemetryAt: null,
      lastLocation: null,
      upcomingEtas: [],
    };
  }

  /**
   * Explicitly requests a state transition, rejecting disallowed transitions cleanly.
   */
  public transitionExplicitly(
    snapshot: JourneySnapshot,
    targetState: JourneyState,
  ):
    | { readonly ok: true; readonly snapshot: JourneySnapshot }
    | { readonly ok: false; readonly error: InvalidStateTransitionError } {
    const check = validateJourneyTransition(snapshot.state, targetState);
    if (!check.ok) {
      return check;
    }
    return {
      ok: true,
      snapshot: {
        ...snapshot,
        state: targetState,
        lastNominalState: isNominalState(targetState) ? targetState : snapshot.lastNominalState,
      },
    };
  }

  public evaluateTelemetry(
    snapshot: JourneySnapshot,
    route: JourneyRouteConfig,
    telemetry: NormalizedTelemetryRecord,
    spatialOverride?: SpatialPointMetrics,
  ): JourneyEvaluationResult {
    if (snapshot.state === 'COMPLETED' || snapshot.state === 'CANCELLED') {
      return { snapshot, events: [], rejectedTransitions: [] };
    }

    const orderedStops = [...route.stops].sort((a, b) => a.sequenceOrder - b.sequenceOrder);
    const point: Coordinates = { lat: telemetry.lat, lng: telemetry.lng };
    const tsMs = Date.parse(telemetry.deviceTs);
    const scheduledDepMs = Date.parse(route.scheduledDepartureAt);

    const events: JourneyDomainEvent[] = [];
    const rejectedTransitions: InvalidStateTransitionError[] = [];

    if (
      snapshot.lastTelemetryAt !== null &&
      Date.parse(telemetry.deviceTs) < Date.parse(snapshot.lastTelemetryAt)
    ) {
      return { snapshot, events: [], rejectedTransitions: [] };
    }
    const stateBox: { current: JourneyState; lastNominal: JourneyState } = {
      current: snapshot.state,
      lastNominal: snapshot.lastNominalState,
    };
    let currentStopIndex = snapshot.currentStopIndex;
    const stopStates = [...snapshot.stopStates];
    let isDelayed = snapshot.isDelayed;
    let delayEpisode = snapshot.delayEpisode;
    const gpsLossEpisode = snapshot.gpsLossEpisode;
    let startedEmitted = snapshot.startedEmitted;
    let enRouteSchoolEmitted = snapshot.enRouteSchoolEmitted;
    let completedEmitted = snapshot.completedEmitted;

    const tryMoveTo = (nextState: JourneyState): boolean => {
      if (stateBox.current === nextState) {
        return true;
      }
      const check = validateJourneyTransition(stateBox.current, nextState);
      if (!check.ok) {
        rejectedTransitions.push(check.error);
        return false;
      }
      stateBox.current = nextState;
      if (isNominalState(nextState)) {
        stateBox.lastNominal = nextState;
      }
      return true;
    };

    const pushEvent = (params: {
      eventType: JourneyDomainEventType;
      idempotencyKey: string;
      previousState: JourneyState;
      stopId?: string;
      stopName?: string;
      etaMinutes?: number;
      delayMinutes?: number;
      corridorDistanceMeters?: number;
      metadata?: Record<string, string | number | boolean>;
    }): void => {
      events.push(
        JourneyDomainEventSchema.parse({
          eventId: randomUUID(),
          idempotencyKey: params.idempotencyKey,
          eventType: params.eventType,
          schoolId: snapshot.schoolId,
          tripId: snapshot.tripId,
          routeId: snapshot.routeId,
          busId: snapshot.busId,
          ...(params.stopId ? { stopId: params.stopId } : {}),
          ...(params.stopName ? { stopName: params.stopName } : {}),
          previousState: params.previousState,
          currentState: stateBox.current,
          occurredAt: telemetry.deviceTs,
          location: point,
          ...(params.etaMinutes !== undefined ? { etaMinutes: params.etaMinutes } : {}),
          ...(params.delayMinutes !== undefined ? { delayMinutes: params.delayMinutes } : {}),
          ...(params.corridorDistanceMeters !== undefined
            ? { corridorDistanceMeters: params.corridorDistanceMeters }
            : {}),
          metadata: params.metadata ?? {},
        }),
      );
    };

    // 1. Recover from EXCEPTION_GPS_LOSS when fresh telemetry arrives
    if (stateBox.current === 'EXCEPTION_GPS_LOSS') {
      const prev = stateBox.current;
      const restoreTarget: JourneyState = startedEmitted ? stateBox.lastNominal : 'SCHEDULED';
      if (tryMoveTo(restoreTarget)) {
        pushEvent({
          eventType: 'GPS_SIGNAL_RESTORED',
          idempotencyKey: `trip:${snapshot.tripId}:gps_signal_restored:ep:${gpsLossEpisode}`,
          previousState: prev,
        });
      }
    }

    // 2. Start journey from SCHEDULED once vehicle ignition is active or moving
    const initialTargetStop = orderedStops[currentStopIndex];
    if (stateBox.current === 'SCHEDULED' && (telemetry.ignitionOn || telemetry.speedKmh >= 2)) {
      const prev = stateBox.current;
      const firstPhase: JourneyState = initialTargetStop?.isSchoolTerminal
        ? 'EN_ROUTE_SCHOOL'
        : 'EN_ROUTE_PICKUP';
      if (tryMoveTo(firstPhase) && !startedEmitted) {
        startedEmitted = true;
        pushEvent({
          eventType: 'JOURNEY_STARTED',
          idempotencyKey: `trip:${snapshot.tripId}:journey_started`,
          previousState: prev,
        });
      }
    }

    // Compute geospatial metrics (PostGIS override when provided, else Turf-compatible spherical polyline math)
    const fallbackPolyline =
      route.corridorPolyline.length >= 2
        ? route.corridorPolyline
        : orderedStops.map((s) => s.location);
    const corridorDistanceMeters =
      spatialOverride?.corridorDistanceMeters ??
      pointToPolylineDistanceMeters(point, fallbackPolyline).distanceMeters;

    const completedStopIds = new Set<string>();
    for (let i = 0; i < stopStates.length; i++) {
      const st = stopStates[i];
      if (st && (st.visitState === 'DEPARTED' || st.visitState === 'SKIPPED')) {
        completedStopIds.add(st.stopId);
      }
    }

    const upcomingEtas = computeUpcomingStopEtas({
      busLocation: point,
      currentSpeedKmh: telemetry.speedKmh,
      nowMs: tsMs,
      scheduledDepartureMs: scheduledDepMs,
      corridorPolyline: fallbackPolyline,
      stops: orderedStops,
      completedStopIds,
      stopDistanceOverridesMeters: spatialOverride?.stopDistancesMeters,
    });

    // 3. Evaluate route corridor deviation (only while journey is actively underway)
    let corridorState = snapshot.corridor;
    if (stateBox.current !== 'SCHEDULED') {
      const effectiveBuffer = route.corridorBufferMeters ?? this.thresholds.corridorBufferMeters;
      const devResult = evaluateCorridorDeviation(corridorState, corridorDistanceMeters, {
        bufferMeters: effectiveBuffer,
        consecutivePointsRequired: this.thresholds.deviationConsecutivePoints,
      });
      corridorState = devResult.next;

      if (
        devResult.triggeredDeviation &&
        stateBox.current !== 'AT_STOP' &&
        stateBox.current !== 'BOARDING_WINDOW'
      ) {
        const prev = stateBox.current;
        if (tryMoveTo('EXCEPTION_DEVIATION')) {
          pushEvent({
            eventType: 'ROUTE_DEVIATED',
            idempotencyKey: `trip:${snapshot.tripId}:route_deviated:ep:${corridorState.deviationEpisode}`,
            previousState: prev,
            corridorDistanceMeters,
            metadata: {
              bufferMeters: effectiveBuffer,
              consecutivePoints: corridorState.consecutiveOutsideCount,
            },
          });
        }
      } else if (devResult.resolvedDeviation && stateBox.current === 'EXCEPTION_DEVIATION') {
        const prev = stateBox.current;
        if (tryMoveTo(stateBox.lastNominal)) {
          pushEvent({
            eventType: 'ROUTE_RESUMED',
            idempotencyKey: `trip:${snapshot.tripId}:route_resumed:ep:${corridorState.deviationEpisode}`,
            previousState: prev,
            corridorDistanceMeters,
          });
        }
      }
    }

    // 4. Evaluate active target stop geofence with hysteresis
    const activeStopDef = orderedStops[currentStopIndex];
    const activeStopSnap = stopStates[currentStopIndex];

    if (stateBox.current !== 'SCHEDULED' && activeStopDef && activeStopSnap) {
      const distToStop =
        spatialOverride?.stopDistancesMeters.get(activeStopDef.stopId) ??
        haversineDistanceMeters(point, activeStopDef.location);

      const exitRadius =
        activeStopDef.exitRadiusMeters ??
        Math.round(activeStopDef.enterRadiusMeters * this.thresholds.hysteresisExitFactor * 100) /
          100;

      const hyst = evaluateStopGeofenceHysteresis(activeStopSnap, {
        distanceMeters: distToStop,
        timestampMs: tsMs,
        config: {
          enterRadiusMeters: activeStopDef.enterRadiusMeters,
          exitRadiusMeters: exitRadius,
          approachingRadiusMeters: this.thresholds.approachingRadiusMeters,
          minDwellMs: this.thresholds.stopMinDwellSeconds * 1000,
          exitConfirmPoints: this.thresholds.exitConfirmPoints,
        },
      });

      let updatedStopSnap = hyst.next;
      const stopEta = upcomingEtas.find((e) => e.stopId === activeStopDef.stopId);

      if (
        hyst.becameApproaching &&
        !updatedStopSnap.approachingEmitted &&
        stateBox.current !== 'EXCEPTION_DEVIATION'
      ) {
        const prev = stateBox.current;
        if (tryMoveTo('APPROACHING_STOP')) {
          updatedStopSnap = { ...updatedStopSnap, approachingEmitted: true };
          pushEvent({
            eventType: 'BUS_APPROACHING',
            idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:bus_approaching`,
            previousState: prev,
            stopId: activeStopDef.stopId,
            stopName: activeStopDef.stopName,
            etaMinutes: stopEta?.etaMinutes,
            metadata: { distanceMeters: Math.round(distToStop) },
          });
        }
      }

      if (hyst.confirmedEntry) {
        // Entering a valid route stop also resolves any active corridor deviation
        if (corridorState.isDeviated) {
          corridorState = {
            ...corridorState,
            isDeviated: false,
            consecutiveOutsideCount: 0,
          };
        }

        const isFinalTerminal =
          activeStopDef.isSchoolTerminal && currentStopIndex === orderedStops.length - 1;

        if (isFinalTerminal) {
          const prevBeforeStop = stateBox.current;
          if (tryMoveTo('AT_STOP') && !updatedStopSnap.arrivedEmitted) {
            updatedStopSnap = {
              ...updatedStopSnap,
              arrivedEmitted: true,
              departedEmitted: true,
              visitState: 'DEPARTED',
            };
            pushEvent({
              eventType: 'BUS_ARRIVED_STOP',
              idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:bus_arrived`,
              previousState: prevBeforeStop,
              stopId: activeStopDef.stopId,
              stopName: activeStopDef.stopName,
            });
          }

          const prevBeforeComplete = stateBox.current;
          if (tryMoveTo('COMPLETED') && !completedEmitted) {
            completedEmitted = true;
            pushEvent({
              eventType: 'JOURNEY_COMPLETED',
              idempotencyKey: `trip:${snapshot.tripId}:journey_completed`,
              previousState: prevBeforeComplete,
              stopId: activeStopDef.stopId,
              stopName: activeStopDef.stopName,
            });
          }
        } else {
          const prev = stateBox.current;
          if (tryMoveTo('AT_STOP') && !updatedStopSnap.arrivedEmitted) {
            updatedStopSnap = { ...updatedStopSnap, arrivedEmitted: true };
            pushEvent({
              eventType: 'BUS_ARRIVED_STOP',
              idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:bus_arrived`,
              previousState: prev,
              stopId: activeStopDef.stopId,
              stopName: activeStopDef.stopName,
            });
          }

          if (
            stateBox.current === 'AT_STOP' &&
            !updatedStopSnap.boardingEmitted &&
            (telemetry.doorState === 'open' || telemetry.speedKmh <= 3)
          ) {
            const prevStop = stateBox.current;
            if (tryMoveTo('BOARDING_WINDOW')) {
              updatedStopSnap = {
                ...updatedStopSnap,
                visitState: 'BOARDING',
                boardingEmitted: true,
              };
              pushEvent({
                eventType: 'BOARDING_WINDOW_OPENED',
                idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:boarding_window`,
                previousState: prevStop,
                stopId: activeStopDef.stopId,
                stopName: activeStopDef.stopName,
              });
            }
          }
        }
      } else if (
        updatedStopSnap.isInsideGeofence &&
        stateBox.current === 'AT_STOP' &&
        !updatedStopSnap.boardingEmitted &&
        (telemetry.doorState === 'open' || telemetry.speedKmh <= 3)
      ) {
        const prevStop = stateBox.current;
        if (tryMoveTo('BOARDING_WINDOW')) {
          updatedStopSnap = {
            ...updatedStopSnap,
            visitState: 'BOARDING',
            boardingEmitted: true,
          };
          pushEvent({
            eventType: 'BOARDING_WINDOW_OPENED',
            idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:boarding_window`,
            previousState: prevStop,
            stopId: activeStopDef.stopId,
            stopName: activeStopDef.stopName,
          });
        }
      } else if (hyst.confirmedExit) {
        stopStates[currentStopIndex] = { ...updatedStopSnap, departedEmitted: true };
        currentStopIndex += 1;
        const nextStop = orderedStops[currentStopIndex];

        if (!nextStop) {
          const prev = stateBox.current;
          if (tryMoveTo('COMPLETED') && !completedEmitted) {
            completedEmitted = true;
            pushEvent({
              eventType: 'JOURNEY_COMPLETED',
              idempotencyKey: `trip:${snapshot.tripId}:journey_completed`,
              previousState: prev,
            });
          }
        } else {
          const prev = stateBox.current;
          const nextCruiseState: JourneyState = nextStop.isSchoolTerminal
            ? 'EN_ROUTE_SCHOOL'
            : 'EN_ROUTE_PICKUP';

          if (tryMoveTo(nextCruiseState)) {
            pushEvent({
              eventType: 'BUS_DEPARTED_STOP',
              idempotencyKey: `trip:${snapshot.tripId}:stop:${activeStopDef.stopId}:bus_departed`,
              previousState: prev,
              stopId: activeStopDef.stopId,
              stopName: activeStopDef.stopName,
            });

            if (nextCruiseState === 'EN_ROUTE_SCHOOL' && !enRouteSchoolEmitted) {
              enRouteSchoolEmitted = true;
              const schoolEta = upcomingEtas.find((e) => e.stopId === nextStop.stopId);
              pushEvent({
                eventType: 'EN_ROUTE_SCHOOL',
                idempotencyKey: `trip:${snapshot.tripId}:en_route_school`,
                previousState: prev,
                stopId: nextStop.stopId,
                stopName: nextStop.stopName,
                etaMinutes: schoolEta?.etaMinutes,
              });
            }
          }
        }
      }

      if (!hyst.confirmedExit) {
        stopStates[currentStopIndex] = updatedStopSnap;
      }
    }

    // 5. Evaluate schedule delay on active cruise legs
    if (
      stateBox.current !== 'COMPLETED' &&
      stateBox.current !== 'CANCELLED' &&
      stateBox.current !== 'SCHEDULED' &&
      stateBox.current !== 'EXCEPTION_DEVIATION' &&
      stateBox.current !== 'AT_STOP' &&
      stateBox.current !== 'BOARDING_WINDOW'
    ) {
      const nextTargetStop = orderedStops[currentStopIndex];
      const nextEta = nextTargetStop
        ? upcomingEtas.find((e) => e.stopId === nextTargetStop.stopId)
        : upcomingEtas[0];

      if (nextEta) {
        if (!isDelayed && nextEta.delayMinutes >= this.thresholds.delayThresholdMinutes) {
          const prev = stateBox.current;
          if (tryMoveTo('EXCEPTION_DELAY')) {
            isDelayed = true;
            delayEpisode += 1;
            pushEvent({
              eventType: 'TRIP_DELAYED',
              idempotencyKey: `trip:${snapshot.tripId}:trip_delayed:ep:${delayEpisode}`,
              previousState: prev,
              stopId: nextEta.stopId,
              stopName: nextEta.stopName,
              etaMinutes: nextEta.etaMinutes,
              delayMinutes: nextEta.delayMinutes,
            });
          }
        } else if (
          isDelayed &&
          stateBox.current === 'EXCEPTION_DELAY' &&
          nextEta.delayMinutes <= Math.max(0, this.thresholds.delayThresholdMinutes - 3)
        ) {
          const prev = stateBox.current;
          if (tryMoveTo(stateBox.lastNominal)) {
            isDelayed = false;
            pushEvent({
              eventType: 'TRIP_DELAY_RESOLVED',
              idempotencyKey: `trip:${snapshot.tripId}:trip_delay_resolved:ep:${delayEpisode}`,
              previousState: prev,
              stopId: nextEta.stopId,
              stopName: nextEta.stopName,
              etaMinutes: nextEta.etaMinutes,
              delayMinutes: nextEta.delayMinutes,
            });
          }
        }
      }
    }

    // Recompute clean upcoming ETAs after any stop completion updates
    const finalCompletedIds = new Set<string>();
    for (const st of stopStates) {
      if (st.visitState === 'DEPARTED' || st.visitState === 'SKIPPED') {
        finalCompletedIds.add(st.stopId);
      }
    }

    const finalEtas =
      stateBox.current === 'COMPLETED'
        ? []
        : computeUpcomingStopEtas({
            busLocation: point,
            currentSpeedKmh: telemetry.speedKmh,
            nowMs: tsMs,
            scheduledDepartureMs: scheduledDepMs,
            corridorPolyline: fallbackPolyline,
            stops: orderedStops,
            completedStopIds: finalCompletedIds,
            stopDistanceOverridesMeters: spatialOverride?.stopDistancesMeters,
          });

    return {
      snapshot: {
        ...snapshot,
        state: stateBox.current,
        lastNominalState: stateBox.lastNominal,
        currentStopIndex,
        stopStates,
        corridor: corridorState,
        isDelayed,
        delayEpisode,
        gpsLossEpisode,
        startedEmitted,
        enRouteSchoolEmitted,
        completedEmitted,
        lastTelemetryAt: telemetry.deviceTs,
        lastLocation: point,
        upcomingEtas: finalEtas,
      },
      events,
      rejectedTransitions,
    };
  }

  /**
   * Watchdog check triggered periodically to detect GPS signal loss when no valid telemetry
   * frame has arrived within `gpsLossTimeoutSeconds`.
   */
  public evaluateGpsWatchdog(snapshot: JourneySnapshot, nowIso: string): JourneyEvaluationResult {
    if (
      snapshot.state === 'SCHEDULED' ||
      snapshot.state === 'COMPLETED' ||
      snapshot.state === 'CANCELLED' ||
      snapshot.state === 'EXCEPTION_GPS_LOSS' ||
      snapshot.lastTelemetryAt === null
    ) {
      return { snapshot, events: [], rejectedTransitions: [] };
    }

    const silenceMs = Date.parse(nowIso) - Date.parse(snapshot.lastTelemetryAt);
    if (silenceMs < this.thresholds.gpsLossTimeoutSeconds * 1000) {
      return { snapshot, events: [], rejectedTransitions: [] };
    }

    const check = validateJourneyTransition(snapshot.state, 'EXCEPTION_GPS_LOSS');
    if (!check.ok) {
      return { snapshot, events: [], rejectedTransitions: [check.error] };
    }

    const nextEpisode = snapshot.gpsLossEpisode + 1;
    const prevState = snapshot.state;

    const lostEvent = JourneyDomainEventSchema.parse({
      eventId: randomUUID(),
      idempotencyKey: `trip:${snapshot.tripId}:gps_signal_lost:ep:${nextEpisode}`,
      eventType: 'GPS_SIGNAL_LOST',
      schoolId: snapshot.schoolId,
      tripId: snapshot.tripId,
      routeId: snapshot.routeId,
      busId: snapshot.busId,
      previousState: prevState,
      currentState: 'EXCEPTION_GPS_LOSS',
      occurredAt: nowIso,
      ...(snapshot.lastLocation ? { location: snapshot.lastLocation } : {}),
      metadata: {
        silenceSeconds: Math.round(silenceMs / 1000),
        thresholdSeconds: this.thresholds.gpsLossTimeoutSeconds,
      },
    });

    return {
      snapshot: {
        ...snapshot,
        state: 'EXCEPTION_GPS_LOSS',
        gpsLossEpisode: nextEpisode,
      },
      events: [lostEvent],
      rejectedTransitions: [],
    };
  }
}
