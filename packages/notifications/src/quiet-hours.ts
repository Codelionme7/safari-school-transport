export interface QuietHoursEvaluationInput {
  readonly now: Date;
  readonly enabled: boolean;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly timezone: string;
  readonly isCriticalAlert?: boolean;
  readonly criticalBypassQuietHours?: boolean;
}

export interface QuietHoursEvaluationResult {
  readonly suppressed: boolean;
  readonly localMinutesSinceMidnight: number;
  readonly localTimeFormatted: string;
}

function parseHhMmToMinutes(hhmm: string): number {
  const parts = hhmm.trim().split(':');
  const hours = Number(parts[0] ?? 0);
  const minutes = Number(parts[1] ?? 0);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    return 0;
  }
  return Math.max(0, Math.min(23, hours)) * 60 + Math.max(0, Math.min(59, minutes));
}

function resolveLocalMinutesInTimezone(
  now: Date,
  timezone: string,
): {
  minutes: number;
  formatted: string;
} {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(now);
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const minStr = parts.find((p) => p.type === 'minute')?.value ?? '00';
    const h = Number(hourStr) % 24;
    const m = Number(minStr) % 60;
    const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    return { minutes: h * 60 + m, formatted };
  } catch {
    const h = now.getUTCHours();
    const m = now.getUTCMinutes();
    const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    return { minutes: h * 60 + m, formatted };
  }
}

/**
 * Evaluates whether `now` falls inside a guardian's configured quiet-hours window
 * `[quietHoursStart, quietHoursEnd)` in their local IANA timezone.
 *
 * Supports both overnight wrap-around windows (e.g. `21:00` -> `06:00`) and
 * daytime windows (e.g. `13:00` -> `15:00`).
 */
export function evaluateQuietHours(input: QuietHoursEvaluationInput): QuietHoursEvaluationResult {
  const local = resolveLocalMinutesInTimezone(input.now, input.timezone);

  if (!input.enabled) {
    return {
      suppressed: false,
      localMinutesSinceMidnight: local.minutes,
      localTimeFormatted: local.formatted,
    };
  }

  if (input.isCriticalAlert && input.criticalBypassQuietHours) {
    return {
      suppressed: false,
      localMinutesSinceMidnight: local.minutes,
      localTimeFormatted: local.formatted,
    };
  }

  const startMins = parseHhMmToMinutes(input.quietHoursStart);
  const endMins = parseHhMmToMinutes(input.quietHoursEnd);

  if (startMins === endMins) {
    return {
      suppressed: false,
      localMinutesSinceMidnight: local.minutes,
      localTimeFormatted: local.formatted,
    };
  }

  const inQuietWindow =
    startMins < endMins
      ? local.minutes >= startMins && local.minutes < endMins
      : local.minutes >= startMins || local.minutes < endMins;

  return {
    suppressed: inQuietWindow,
    localMinutesSinceMidnight: local.minutes,
    localTimeFormatted: local.formatted,
  };
}
