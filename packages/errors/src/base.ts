import type { ErrorCode } from './codes.js';

export type ErrorDetails = Record<string, unknown>;

export interface AppErrorOptions {
  code: ErrorCode;
  message: string;
  httpStatus: number;
  isOperational?: boolean;
  details?: ErrorDetails;
  correlationId?: string;
  tenantId?: string;
  cause?: unknown;
}

export interface SerializedAppError {
  name: string;
  code: ErrorCode;
  message: string;
  httpStatus: number;
  isOperational: boolean;
  timestamp: string;
  correlationId?: string;
  tenantId?: string;
  details?: ErrorDetails;
  stack?: string;
}

export interface HttpErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    correlationId?: string;
    details?: ErrorDetails;
    stack?: string;
  };
  timestamp: string;
}

/**
 * Base typed domain error with safe serialization for logs and HTTP responses.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly httpStatus: number;
  public readonly isOperational: boolean;
  public readonly details?: ErrorDetails;
  public readonly correlationId?: string;
  public readonly tenantId?: string;
  public readonly timestamp: string;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.isOperational = options.isOperational ?? true;
    this.details = options.details;
    this.correlationId = options.correlationId;
    this.tenantId = options.tenantId;
    this.timestamp = new Date().toISOString();

    Object.setPrototypeOf(this, new.target.prototype);
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, new.target);
    }
  }

  public toJSON(options?: { includeStack?: boolean }): SerializedAppError {
    const serialized: SerializedAppError = {
      name: this.name,
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
      isOperational: this.isOperational,
      timestamp: this.timestamp,
    };

    if (this.correlationId !== undefined) {
      serialized.correlationId = this.correlationId;
    }
    if (this.tenantId !== undefined) {
      serialized.tenantId = this.tenantId;
    }
    if (this.details !== undefined) {
      serialized.details = this.details;
    }
    if (options?.includeStack && this.stack !== undefined) {
      serialized.stack = this.stack;
    }

    return serialized;
  }

  public toHttpResponse(options?: { includeStack?: boolean }): HttpErrorEnvelope {
    const envelope: HttpErrorEnvelope = {
      error: {
        code: this.code,
        message: this.isOperational ? this.message : 'An internal error occurred',
      },
      timestamp: this.timestamp,
    };

    if (this.correlationId !== undefined) {
      envelope.error.correlationId = this.correlationId;
    }
    if (this.isOperational && this.details !== undefined) {
      envelope.error.details = this.details;
    }
    if (options?.includeStack && this.stack !== undefined) {
      envelope.error.stack = this.stack;
    }

    return envelope;
  }
}
