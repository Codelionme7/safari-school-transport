import type {
  AttendantBoardingEventType,
  BoardingDomainEventType,
  EffectiveStudentBoardingStatus,
} from '@repo/types';

export type AnyBoardingAction = AttendantBoardingEventType | 'ABSENT';

const CAUSAL_STATUS_PRECEDENCE: Readonly<Record<EffectiveStudentBoardingStatus, number>> = {
  ASSIGNED: 0,
  CANCELLED: 0,
  ABSENT: 1,
  BOARDED: 2,
  ALIGHTED: 3,
  EXCEPTION: 4,
};

export function mapBoardingActionToStudentStatus(
  action: AnyBoardingAction,
): EffectiveStudentBoardingStatus {
  switch (action) {
    case 'BOARDED':
      return 'BOARDED';
    case 'ALIGHTED':
      return 'ALIGHTED';
    case 'NO_SHOW':
    case 'ABSENT':
      return 'ABSENT';
    case 'EXCEPTION':
      return 'EXCEPTION';
  }
}

export function normalizeAttendantEventType(action: AnyBoardingAction): AttendantBoardingEventType {
  return action === 'ABSENT' ? 'NO_SHOW' : action;
}

export function mapBoardingActionToDomainEventType(
  action: AnyBoardingAction,
): BoardingDomainEventType {
  switch (action) {
    case 'BOARDED':
      return 'STUDENT_BOARDED';
    case 'ALIGHTED':
      return 'STUDENT_ALIGHTED';
    case 'NO_SHOW':
    case 'ABSENT':
      return 'STUDENT_NO_SHOW';
    case 'EXCEPTION':
      return 'STUDENT_BOARDING_EXCEPTION';
  }
}

export interface ClampedTimestampResult {
  readonly effectiveDeviceTs: string;
  readonly effectiveDeviceTsMs: number;
  readonly clockSkewClamped: boolean;
}

/**
 * Clamps future-skewed offline device clocks (`device_ts > server_ts + maxFutureSkewSeconds`)
 * so a misconfigured tablet clock cannot permanently lock out subsequent valid scans.
 */
export function clampDeviceTimestamp(
  deviceTsIso: string,
  serverTsIso: string,
  maxFutureSkewSeconds = 300,
): ClampedTimestampResult {
  const rawMs = Date.parse(deviceTsIso);
  const serverMs = Date.parse(serverTsIso);
  const maxAllowedMs = serverMs + Math.max(0, maxFutureSkewSeconds) * 1000;

  if (rawMs > maxAllowedMs) {
    return {
      effectiveDeviceTs: new Date(serverMs).toISOString(),
      effectiveDeviceTsMs: serverMs,
      clockSkewClamped: true,
    };
  }

  return {
    effectiveDeviceTs: new Date(rawMs).toISOString(),
    effectiveDeviceTsMs: rawMs,
    clockSkewClamped: false,
  };
}

export interface OfflineBoardingResolutionInput {
  readonly incomingIdempotencyKey: string;
  readonly incomingAction: AnyBoardingAction;
  readonly incomingDeviceTs: string;
  readonly serverTs: string;
  readonly currentStatus: EffectiveStudentBoardingStatus;
  readonly currentLastDeviceTs: string | null;
  readonly currentLastIdempotencyKey?: string | null;
  readonly maxFutureSkewSeconds?: number;
}

export interface OfflineBoardingResolutionOutcome {
  readonly effectiveStudentStatus: EffectiveStudentBoardingStatus;
  readonly effectiveDeviceTs: string;
  readonly appliedToCurrentState: boolean;
  readonly supersededByNewerEvent: boolean;
  readonly clockSkewClamped: boolean;
}

/**
 * Deterministically resolves out-of-order / delayed offline attendant boarding confirmations.
 *
 * Ordering rules:
 * 1. Newer `effectiveDeviceTs` wins (`Last-Writer-Wins` by physical scan timestamp).
 * 2. Exact `effectiveDeviceTs` ties break by causal lifecycle precedence
 *    (`ASSIGNED < ABSENT/NO_SHOW < BOARDED < ALIGHTED < EXCEPTION`), then lexical `idempotency_key`.
 * 3. `CANCELLED` assignments remain `CANCELLED` unless explicitly overridden.
 */
export function resolveOfflineBoardingState(
  input: OfflineBoardingResolutionInput,
): OfflineBoardingResolutionOutcome {
  const clamped = clampDeviceTimestamp(
    input.incomingDeviceTs,
    input.serverTs,
    input.maxFutureSkewSeconds ?? 300,
  );
  const candidateStatus = mapBoardingActionToStudentStatus(input.incomingAction);

  if (input.currentStatus === 'CANCELLED') {
    return {
      effectiveStudentStatus: 'CANCELLED',
      effectiveDeviceTs: clamped.effectiveDeviceTs,
      appliedToCurrentState: false,
      supersededByNewerEvent: true,
      clockSkewClamped: clamped.clockSkewClamped,
    };
  }

  if (input.currentLastDeviceTs === null) {
    return {
      effectiveStudentStatus: candidateStatus,
      effectiveDeviceTs: clamped.effectiveDeviceTs,
      appliedToCurrentState: true,
      supersededByNewerEvent: false,
      clockSkewClamped: clamped.clockSkewClamped,
    };
  }

  const prevMs = Date.parse(input.currentLastDeviceTs);
  if (clamped.effectiveDeviceTsMs > prevMs) {
    return {
      effectiveStudentStatus: candidateStatus,
      effectiveDeviceTs: clamped.effectiveDeviceTs,
      appliedToCurrentState: true,
      supersededByNewerEvent: false,
      clockSkewClamped: clamped.clockSkewClamped,
    };
  }

  if (clamped.effectiveDeviceTsMs < prevMs) {
    return {
      effectiveStudentStatus: input.currentStatus,
      effectiveDeviceTs: clamped.effectiveDeviceTs,
      appliedToCurrentState: false,
      supersededByNewerEvent: true,
      clockSkewClamped: clamped.clockSkewClamped,
    };
  }

  // Exact timestamp tie-breaker: causal precedence, then lexical idempotencyKey
  const candidateRank = CAUSAL_STATUS_PRECEDENCE[candidateStatus];
  const currentRank = CAUSAL_STATUS_PRECEDENCE[input.currentStatus];

  const winsTie =
    candidateRank > currentRank ||
    (candidateRank === currentRank &&
      input.incomingIdempotencyKey.localeCompare(input.currentLastIdempotencyKey ?? '') >= 0);

  if (winsTie) {
    return {
      effectiveStudentStatus: candidateStatus,
      effectiveDeviceTs: clamped.effectiveDeviceTs,
      appliedToCurrentState: true,
      supersededByNewerEvent: false,
      clockSkewClamped: clamped.clockSkewClamped,
    };
  }

  return {
    effectiveStudentStatus: input.currentStatus,
    effectiveDeviceTs: clamped.effectiveDeviceTs,
    appliedToCurrentState: false,
    supersededByNewerEvent: true,
    clockSkewClamped: clamped.clockSkewClamped,
  };
}
