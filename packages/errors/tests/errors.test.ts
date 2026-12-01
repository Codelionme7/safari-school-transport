import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AppError,
  ConfigValidationError,
  ConflictError,
  DatabaseError,
  DependencyUnavailableError,
  ErrorCode,
  ForbiddenError,
  InternalError,
  NotFoundError,
  NotificationDeliveryError,
  RateLimitError,
  TelemetryValidationError,
  TenantIsolationError,
  UnauthorizedError,
  ValidationError,
  isAppError,
  isOperationalError,
  normalizeError,
} from '../src/index.js';

describe('@repo/errors', () => {
  it('assigns expected HTTP statuses, error codes, and operational flags', () => {
    const cases: Array<[AppError, ErrorCode, number, boolean]> = [
      [
        new ConfigValidationError('bad env', ['JWT_SECRET']),
        ErrorCode.CONFIG_VALIDATION_FAILED,
        500,
        false,
      ],
      [new ValidationError('bad input'), ErrorCode.VALIDATION_FAILED, 400, true],
      [new UnauthorizedError(), ErrorCode.UNAUTHORIZED, 401, true],
      [new ForbiddenError(), ErrorCode.FORBIDDEN, 403, true],
      [new TenantIsolationError(), ErrorCode.TENANT_ISOLATION_VIOLATION, 403, true],
      [new NotFoundError('Bus', 'bus-1'), ErrorCode.NOT_FOUND, 404, true],
      [new ConflictError('duplicate'), ErrorCode.CONFLICT, 409, true],
      [new RateLimitError('slow down', 30), ErrorCode.RATE_LIMITED, 429, true],
      [new TelemetryValidationError('bad frame'), ErrorCode.TELEMETRY_VALIDATION_FAILED, 422, true],
      [new DependencyUnavailableError('redis'), ErrorCode.DEPENDENCY_UNAVAILABLE, 503, true],
      [new DatabaseError('query failed'), ErrorCode.DATABASE_ERROR, 500, true],
      [
        new NotificationDeliveryError('sms', 'twilio'),
        ErrorCode.NOTIFICATION_DELIVERY_FAILED,
        502,
        true,
      ],
      [new InternalError(), ErrorCode.INTERNAL_ERROR, 500, false],
    ];

    for (const [err, code, status, operational] of cases) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(AppError);
      expect(isAppError(err)).toBe(true);
      expect(err.code).toBe(code);
      expect(err.httpStatus).toBe(status);
      expect(err.isOperational).toBe(operational);
      expect(isOperationalError(err)).toBe(operational);
    }
  });

  it('never leaks raw input or secret values in ValidationError.fromZodError or ConfigValidationError', () => {
    const secretValue = 'super-secret-leak-12345';
    const schema = z.object({
      jwtSecret: z.string().min(64),
    });
    const result = schema.safeParse({ jwtSecret: secretValue });
    expect(result.success).toBe(false);

    if (!result.success) {
      const validationErr = ValidationError.fromZodError(result.error, {
        correlationId: 'corr-1',
      });
      const serialized = JSON.stringify(validationErr.toHttpResponse());
      expect(serialized).not.toContain(secretValue);
      expect(serialized).toContain('jwtSecret');

      const configErr = ConfigValidationError.fromZodError(result.error);
      expect(configErr.invalidKeys).toEqual(['jwtSecret']);
      expect(JSON.stringify(configErr.toJSON())).not.toContain(secretValue);
    }
  });

  it('hides internal message, details, and stack in non-operational HTTP envelopes by default', () => {
    const err = new InternalError('DB password mismatch on shard-2', {
      details: { rawSql: 'SELECT * FROM secrets' },
      correlationId: 'corr-99',
    });

    const envelope = err.toHttpResponse();
    expect(envelope.error.message).toBe('An internal error occurred');
    expect(envelope.error.details).toBeUndefined();
    expect(envelope.error.stack).toBeUndefined();
    expect(envelope.error.correlationId).toBe('corr-99');
  });

  it('normalizes unknown errors into non-operational InternalError', () => {
    const raw = new TypeError('cannot read property of undefined');
    const normalized = normalizeError(raw, { tenantId: 'tenant-1' });
    expect(normalized).toBeInstanceOf(InternalError);
    expect(normalized.isOperational).toBe(false);
    expect(normalized.tenantId).toBe('tenant-1');
    expect(normalized.cause).toBe(raw);
  });
});
