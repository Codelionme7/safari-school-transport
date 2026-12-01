import { isRlsViolationError } from '@repo/db';
import {
  NotFoundError,
  TenantIsolationError,
  ValidationError,
  isAppError,
  normalizeError,
} from '@repo/errors';
import type { AppLogger } from '@repo/logger';
import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

export function registerErrorHandlers(app: FastifyInstance, logger: AppLogger): void {
  app.setNotFoundHandler(async (request, reply) => {
    const err = new NotFoundError('Route', `${request.method} ${request.url}`, {
      correlationId: request.id,
    });
    return reply.status(err.httpStatus).send(err.toHttpResponse());
  });

  app.setErrorHandler(async (error: unknown, request, reply) => {
    if (error instanceof ZodError) {
      const validationErr = ValidationError.fromZodError(error, {
        correlationId: request.id,
        tenantId: request.actor?.school_id ?? undefined,
      });
      return reply.status(validationErr.httpStatus).send(validationErr.toHttpResponse());
    }

    if (isRlsViolationError(error)) {
      const rlsErr = new TenantIsolationError(
        'Cross-tenant or unauthorized database operation blocked',
        {
          correlationId: request.id,
          tenantId: request.actor?.school_id ?? undefined,
        },
      );
      logger.warn({ err: rlsErr, requestId: request.id }, 'RLS policy blocked database operation');
      return reply.status(rlsErr.httpStatus).send(rlsErr.toHttpResponse());
    }

    if (isAppError(error)) {
      if (!error.isOperational) {
        logger.error({ err: error, requestId: request.id }, 'Non-operational application error');
      }
      const response = error.toHttpResponse();
      if (!response.error.correlationId) {
        response.error.correlationId = request.id;
      }
      return reply.status(error.httpStatus).send(response);
    }

    // Handle Fastify built-in malformed JSON body errors cleanly as 400
    if (
      error !== null &&
      typeof error === 'object' &&
      'statusCode' in error &&
      (error as { statusCode?: unknown }).statusCode === 400
    ) {
      const badBodyErr = new ValidationError('Malformed request payload', {
        correlationId: request.id,
      });
      return reply.status(400).send(badBodyErr.toHttpResponse());
    }

    const normalized = normalizeError(error, {
      correlationId: request.id,
      tenantId: request.actor?.school_id ?? undefined,
    });
    logger.error({ err: error, requestId: request.id }, 'Unhandled API gateway error');
    return reply.status(normalized.httpStatus).send(normalized.toHttpResponse());
  });
}
