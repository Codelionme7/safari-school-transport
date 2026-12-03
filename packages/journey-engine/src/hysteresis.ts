import type { StopVisitState } from '@repo/types';

export interface StopGeofenceSnapshot {
  readonly stopId: string;
  readonly visitState: StopVisitState;
  readonly isInsideGeofence: boolean;
  readonly candidateEnterAtMs: number | null;
  readonly confirmedEnterAtMs: number | null;
  readonly outsideConfirmCount: number;
  readonly approachingEmitted: boolean;
  readonly arrivedEmitted: boolean;
  readonly boardingEmitted: boolean;
  readonly departedEmitted: boolean;
}

export interface StopHysteresisConfig {
  readonly enterRadiusMeters: number;
  readonly exitRadiusMeters: number;
  readonly approachingRadiusMeters: number;
  readonly minDwellMs: number;
  readonly exitConfirmPoints?: number;
}

export interface StopHysteresisResult {
  readonly next: StopGeofenceSnapshot;
  readonly becameApproaching: boolean;
  readonly confirmedEntry: boolean;
  readonly confirmedExit: boolean;
}

export function createInitialStopGeofenceSnapshot(stopId: string): StopGeofenceSnapshot {
  return {
    stopId,
    visitState: 'PENDING',
    isInsideGeofence: false,
    candidateEnterAtMs: null,
    confirmedEnterAtMs: null,
    outsideConfirmCount: 0,
    approachingEmitted: false,
    arrivedEmitted: false,
    boardingEmitted: false,
    departedEmitted: false,
  };
}

/**
 * Evaluates stop geofence entry/exit with strict spatial & temporal hysteresis:
 * - Entry requires crossing `<= enterRadiusMeters` AND dwelling inside `<= exitRadiusMeters` for `>= minDwellMs`.
 * - Once inside, GPS jitter between `enterRadiusMeters` and `exitRadiusMeters` NEVER triggers exit.
 * - Exit requires moving strictly `> exitRadiusMeters` for `exitConfirmPoints` consecutive samples.
 */
export function evaluateStopGeofenceHysteresis(
  prev: StopGeofenceSnapshot,
  params: {
    readonly distanceMeters: number;
    readonly timestampMs: number;
    readonly config: StopHysteresisConfig;
  },
): StopHysteresisResult {
  const enterR = params.config.enterRadiusMeters;
  const exitR = Math.max(enterR + 5, params.config.exitRadiusMeters);
  const approachR = Math.max(exitR + 20, params.config.approachingRadiusMeters);
  const minDwellMs = Math.max(0, params.config.minDwellMs);
  const exitConfirmPoints = Math.max(1, params.config.exitConfirmPoints ?? 2);

  if (prev.visitState === 'DEPARTED' || prev.visitState === 'SKIPPED') {
    return {
      next: prev,
      becameApproaching: false,
      confirmedEntry: false,
      confirmedExit: false,
    };
  }

  // Case 1: Currently confirmed inside the stop geofence
  if (prev.isInsideGeofence) {
    if (params.distanceMeters <= exitR) {
      // Within hysteresis band [0, exitRadiusMeters] -> stay solidly inside without flapping
      return {
        next: prev.outsideConfirmCount === 0 ? prev : { ...prev, outsideConfirmCount: 0 },
        becameApproaching: false,
        confirmedEntry: false,
        confirmedExit: false,
      };
    }

    const nextOutsideCount = prev.outsideConfirmCount + 1;
    if (nextOutsideCount >= exitConfirmPoints) {
      return {
        next: {
          ...prev,
          visitState: 'DEPARTED',
          isInsideGeofence: false,
          candidateEnterAtMs: null,
          outsideConfirmCount: nextOutsideCount,
        },
        becameApproaching: false,
        confirmedEntry: false,
        confirmedExit: true,
      };
    }

    return {
      next: {
        ...prev,
        outsideConfirmCount: nextOutsideCount,
      },
      becameApproaching: false,
      confirmedEntry: false,
      confirmedExit: false,
    };
  }

  // Case 2: Currently outside confirmed geofence -> check entry + minimum dwell window
  if (params.distanceMeters <= enterR) {
    const startEnterMs = prev.candidateEnterAtMs ?? params.timestampMs;
    const elapsedDwellMs = Math.max(0, params.timestampMs - startEnterMs);

    if (elapsedDwellMs >= minDwellMs) {
      return {
        next: {
          ...prev,
          visitState: 'ARRIVED',
          isInsideGeofence: true,
          candidateEnterAtMs: startEnterMs,
          confirmedEnterAtMs: params.timestampMs,
          outsideConfirmCount: 0,
        },
        becameApproaching: false,
        confirmedEntry: true,
        confirmedExit: false,
      };
    }

    const becameApproaching = prev.visitState === 'PENDING';
    return {
      next: {
        ...prev,
        visitState: prev.visitState === 'PENDING' ? 'APPROACHING' : prev.visitState,
        candidateEnterAtMs: startEnterMs,
      },
      becameApproaching,
      confirmedEntry: false,
      confirmedExit: false,
    };
  }

  // Candidate entry already started and bus drifted into hysteresis band (enterR < d <= exitR) while dwelling
  if (prev.candidateEnterAtMs !== null && params.distanceMeters <= exitR) {
    const elapsedDwellMs = Math.max(0, params.timestampMs - prev.candidateEnterAtMs);
    if (elapsedDwellMs >= minDwellMs) {
      return {
        next: {
          ...prev,
          visitState: 'ARRIVED',
          isInsideGeofence: true,
          confirmedEnterAtMs: params.timestampMs,
          outsideConfirmCount: 0,
        },
        becameApproaching: false,
        confirmedEntry: true,
        confirmedExit: false,
      };
    }

    return {
      next: prev,
      becameApproaching: false,
      confirmedEntry: false,
      confirmedExit: false,
    };
  }

  // Outside exitR -> reset any incomplete candidate entry (rejects noisy single-point spikes!)
  const becameApproaching = prev.visitState === 'PENDING' && params.distanceMeters <= approachR;

  return {
    next: {
      ...prev,
      visitState: becameApproaching ? 'APPROACHING' : prev.visitState,
      candidateEnterAtMs: null,
      outsideConfirmCount: 0,
    },
    becameApproaching,
    confirmedEntry: false,
    confirmedExit: false,
  };
}

export interface CorridorDeviationSnapshot {
  readonly isDeviated: boolean;
  readonly consecutiveOutsideCount: number;
  readonly consecutiveInsideCount: number;
  readonly deviationEpisode: number;
  readonly lastCorridorDistanceMeters: number;
}

export interface CorridorDeviationConfig {
  readonly bufferMeters: number;
  readonly consecutivePointsRequired: number;
  readonly recoveryFactor?: number;
  readonly recoveryPointsRequired?: number;
}

export interface CorridorDeviationResult {
  readonly next: CorridorDeviationSnapshot;
  readonly triggeredDeviation: boolean;
  readonly resolvedDeviation: boolean;
}

export function createInitialCorridorSnapshot(): CorridorDeviationSnapshot {
  return {
    isDeviated: false,
    consecutiveOutsideCount: 0,
    consecutiveInsideCount: 0,
    deviationEpisode: 0,
    lastCorridorDistanceMeters: 0,
  };
}

/**
 * Evaluates route corridor deviation with consecutive-point confirmation and recovery hysteresis.
 */
export function evaluateCorridorDeviation(
  prev: CorridorDeviationSnapshot,
  corridorDistanceMeters: number,
  config: CorridorDeviationConfig,
): CorridorDeviationResult {
  const bufferMeters = Math.max(10, config.bufferMeters);
  const recoveryBuffer = bufferMeters * (config.recoveryFactor ?? 0.85);
  const requiredOutside = Math.max(1, config.consecutivePointsRequired);
  const requiredInside = Math.max(1, config.recoveryPointsRequired ?? 2);

  if (!prev.isDeviated) {
    if (corridorDistanceMeters > bufferMeters) {
      const nextOutside = prev.consecutiveOutsideCount + 1;
      if (nextOutside >= requiredOutside) {
        return {
          next: {
            isDeviated: true,
            consecutiveOutsideCount: nextOutside,
            consecutiveInsideCount: 0,
            deviationEpisode: prev.deviationEpisode + 1,
            lastCorridorDistanceMeters: corridorDistanceMeters,
          },
          triggeredDeviation: true,
          resolvedDeviation: false,
        };
      }
      return {
        next: {
          ...prev,
          consecutiveOutsideCount: nextOutside,
          consecutiveInsideCount: 0,
          lastCorridorDistanceMeters: corridorDistanceMeters,
        },
        triggeredDeviation: false,
        resolvedDeviation: false,
      };
    }

    return {
      next: {
        ...prev,
        consecutiveOutsideCount: 0,
        lastCorridorDistanceMeters: corridorDistanceMeters,
      },
      triggeredDeviation: false,
      resolvedDeviation: false,
    };
  }

  // Currently in deviated state -> require recoveryPointsRequired inside recoveryBuffer
  if (corridorDistanceMeters <= recoveryBuffer) {
    const nextInside = prev.consecutiveInsideCount + 1;
    if (nextInside >= requiredInside) {
      return {
        next: {
          ...prev,
          isDeviated: false,
          consecutiveOutsideCount: 0,
          consecutiveInsideCount: nextInside,
          lastCorridorDistanceMeters: corridorDistanceMeters,
        },
        triggeredDeviation: false,
        resolvedDeviation: true,
      };
    }
    return {
      next: {
        ...prev,
        consecutiveInsideCount: nextInside,
        lastCorridorDistanceMeters: corridorDistanceMeters,
      },
      triggeredDeviation: false,
      resolvedDeviation: false,
    };
  }

  return {
    next: {
      ...prev,
      consecutiveInsideCount: 0,
      consecutiveOutsideCount: prev.consecutiveOutsideCount + 1,
      lastCorridorDistanceMeters: corridorDistanceMeters,
    },
    triggeredDeviation: false,
    resolvedDeviation: false,
  };
}
