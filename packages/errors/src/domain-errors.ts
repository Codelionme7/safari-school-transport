import type { ZodError } from 'zod';
import { AppError, type ErrorDetails } from './base.js';
import { ErrorCode } from './codes.js';

export interface ErrorContextOptions {
  correlationId?: string;
  tenantId?: string;
  details?: ErrorDetails;
  cause?: unknown;
}

export interface SanitizedValidationIssue {
  path: string;
  code: string;
  message: string;
}

function extractSafeZodIssues(zodError: ZodError): SanitizedValidationIssue[] {
  return zodError.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : 'root',
    code: issue.code,
    message: issue.message,
  }));
}

/**
 * Thrown at startup when environment configuration fails strict validation.
 * Never includes raw secret values in its message or details.
 */
export class ConfigValidationError extends AppError {
  public readonly invalidKeys: string[];

  constructor(
    message: string,
    invalidKeys: string[] = [],
    options?: Omit<ErrorContextOptions, 'details'> & { details?: ErrorDetails },
  ) {
    super({
      code: ErrorCode.CONFIG_VALIDATION_FAILED,
      message,
      httpStatus: 500,
      isOperational: false,
      details: {
        invalidKeys,
        ...(options?.details ?? {}),
      },
      correlationId: options?.correlationId,
      tenantId: options?.tenantId,
      cause: options?.cause,
    });
    this.invalidKeys = invalidKeys;
  }

  public static fromZodError(
    zodError: ZodError,
    options?: ErrorContextOptions,
  ): ConfigValidationError {
    const issues = extractSafeZodIssues(zodError);
    const invalidKeys = Array.from(new Set(issues.map((i) => i.path)));
    return new ConfigValidationError(
      `Configuration validation failed for keys: ${invalidKeys.join(', ')}`,
      invalidKeys,
      {
        ...options,
        details: {
          issues,
          ...(options?.details ?? {}),
        },
      },
    );
  }
}

export class ValidationError extends AppError {
  constructor(message: string, options?: ErrorContextOptions) {
    super({
      code: ErrorCode.VALIDATION_FAILED,
      message,
      httpStatus: 400,
      isOperational: true,
      ...options,
    });
  }

  public static fromZodError(
    zodError: ZodError,
    options?: Omit<ErrorContextOptions, 'details'> & { message?: string },
  ): ValidationError {
    const issues = extractSafeZodIssues(zodError);
    return new ValidationError(options?.message ?? 'Input validation failed', {
      correlationId: options?.correlationId,
      tenantId: options?.tenantId,
      cause: options?.cause ?? zodError,
      details: { issues },
    });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication is required', options?: ErrorContextOptions) {
    super({
      code: ErrorCode.UNAUTHORIZED,
      message,
      httpStatus: 401,
      isOperational: true,
      ...options,
    });
  }
}

export class ForbiddenError extends AppError {
  constructor(
    message = 'Insufficient permissions to perform this action',
    options?: ErrorContextOptions,
  ) {
    super({
      code: ErrorCode.FORBIDDEN,
      message,
      httpStatus: 403,
      isOperational: true,
      ...options,
    });
  }
}

export class TenantIsolationError extends AppError {
  constructor(
    message = 'Cross-tenant resource access is forbidden',
    options?: ErrorContextOptions,
  ) {
    super({
      code: ErrorCode.TENANT_ISOLATION_VIOLATION,
      message,
      httpStatus: 403,
      isOperational: true,
      ...options,
    });
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, identifier?: string, options?: ErrorContextOptions) {
    const message =
      identifier !== undefined
        ? `${resource} "${identifier}" was not found`
        : `${resource} was not found`;
    super({
      code: ErrorCode.NOT_FOUND,
      message,
      httpStatus: 404,
      isOperational: true,
      ...options,
    });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, options?: ErrorContextOptions) {
    super({
      code: ErrorCode.CONFLICT,
      message,
      httpStatus: 409,
      isOperational: true,
      ...options,
    });
  }
}

export class InvalidStateTransitionError extends AppError {
  public readonly fromState: string;
  public readonly toState: string;

  constructor(fromState: string, toState: string, reason?: string, options?: ErrorContextOptions) {
    const suffix = reason ? `: ${reason}` : '';
    super({
      code: ErrorCode.INVALID_STATE_TRANSITION,
      message: `Invalid state transition from "${fromState}" to "${toState}"${suffix}`,
      httpStatus: 409,
      isOperational: true,
      ...options,
      details: {
        fromState,
        toState,
        ...(options?.details ?? {}),
      },
    });
    this.fromState = fromState;
    this.toState = toState;
  }
}

export class RateLimitError extends AppError {
  public readonly retryAfterSeconds?: number;

  constructor(
    message = 'Too many requests',
    retryAfterSeconds?: number,
    options?: ErrorContextOptions,
  ) {
    super({
      code: ErrorCode.RATE_LIMITED,
      message,
      httpStatus: 429,
      isOperational: true,
      ...options,
      details:
        retryAfterSeconds !== undefined
          ? { retryAfterSeconds, ...(options?.details ?? {}) }
          : options?.details,
    });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class TelemetryValidationError extends AppError {
  constructor(message: string, options?: ErrorContextOptions) {
    super({
      code: ErrorCode.TELEMETRY_VALIDATION_FAILED,
      message,
      httpStatus: 422,
      isOperational: true,
      ...options,
    });
  }

  public static fromZodError(
    zodError: ZodError,
    options?: Omit<ErrorContextOptions, 'details'>,
  ): TelemetryValidationError {
    const issues = extractSafeZodIssues(zodError);
    return new TelemetryValidationError('Telemetry payload validation failed', {
      ...options,
      cause: options?.cause ?? zodError,
      details: { issues },
    });
  }
}

export class DependencyUnavailableError extends AppError {
  public readonly dependency: string;

  constructor(dependency: string, message?: string, options?: ErrorContextOptions) {
    super({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      message: message ?? `Required dependency "${dependency}" is unavailable`,
      httpStatus: 503,
      isOperational: true,
      ...options,
      details: { dependency, ...(options?.details ?? {}) },
    });
    this.dependency = dependency;
  }
}

export class NotificationDeliveryError extends AppError {
  public readonly channel: string;
  public readonly provider: string;

  constructor(channel: string, provider: string, message?: string, options?: ErrorContextOptions) {
    super({
      code: ErrorCode.NOTIFICATION_DELIVERY_FAILED,
      message: message ?? `Failed to deliver ${channel} notification via ${provider}`,
      httpStatus: 502,
      isOperational: true,
      ...options,
      details: { channel, provider, ...(options?.details ?? {}) },
    });
    this.channel = channel;
    this.provider = provider;
  }
}

export class DatabaseError extends AppError {
  constructor(message = 'A database operation failed', options?: ErrorContextOptions) {
    super({
      code: ErrorCode.DATABASE_ERROR,
      message,
      httpStatus: 500,
      isOperational: true,
      ...options,
    });
  }
}

export class InternalError extends AppError {
  constructor(message = 'An unexpected internal error occurred', options?: ErrorContextOptions) {
    super({
      code: ErrorCode.INTERNAL_ERROR,
      message,
      httpStatus: 500,
      isOperational: false,
      ...options,
    });
  }
}
