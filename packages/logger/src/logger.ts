import {
  pino,
  stdTimeFunctions,
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from 'pino';
import { getLogContext } from './context.js';
import { PINO_REDACT_PATHS, sanitizeLogValue } from './redaction.js';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface CreateLoggerOptions {
  service: string;
  version?: string;
  env?: string;
  level?: LogLevel;
  pretty?: boolean;
  destination?: DestinationStream;
}

export type AppLogger = Logger;

/**
 * Creates a structured JSON Pino logger with automatic multi-tenant context injection
 * and PII/secret redaction across both object fields and message strings.
 */
export function createLogger(options: CreateLoggerOptions): AppLogger {
  const pinoOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: {
      service: options.service,
      version: options.version ?? '0.1.0',
      env: options.env ?? 'development',
    },
    timestamp: stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    mixin() {
      const ctx = getLogContext();
      return Object.keys(ctx).length > 0 ? { ...ctx } : {};
    },
    serializers: {
      err(error: unknown) {
        return sanitizeLogValue(error);
      },
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitizedArgs = inputArgs.map((arg) => sanitizeLogValue(arg));
        Reflect.apply(method, this, sanitizedArgs);
      },
    },
  };

  if (options.pretty && !options.destination) {
    pinoOptions.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname',
      },
    };
  }

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

/**
 * Creates a child logger with sanitized static bindings.
 */
export function createChildLogger(logger: AppLogger, bindings: Record<string, unknown>): AppLogger {
  const sanitized = sanitizeLogValue(bindings);
  const safeBindings =
    sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)
      ? (sanitized as Record<string, unknown>)
      : {};
  return logger.child(safeBindings);
}
