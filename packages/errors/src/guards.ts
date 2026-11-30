import { AppError } from './base.js';
import { InternalError } from './domain-errors.js';

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function isOperationalError(error: unknown): boolean {
  return isAppError(error) && error.isOperational;
}

/**
 * Safely normalizes any thrown value into a typed AppError without leaking internals.
 */
export function normalizeError(
  error: unknown,
  context?: { correlationId?: string; tenantId?: string },
): AppError {
  if (isAppError(error)) {
    return error;
  }

  return new InternalError('An unexpected internal error occurred', {
    correlationId: context?.correlationId,
    tenantId: context?.tenantId,
    cause: error,
  });
}
