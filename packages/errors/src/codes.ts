/**
 * Canonical domain error codes shared across API services, ingestion workers, and CLI tools.
 */
export const ErrorCode = {
  // Platform & configuration
  CONFIG_VALIDATION_FAILED: 'CONFIG_VALIDATION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  DEPENDENCY_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  DATABASE_ERROR: 'DATABASE_ERROR',

  // Auth & multi-tenant isolation
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  TENANT_ISOLATION_VIOLATION: 'TENANT_ISOLATION_VIOLATION',

  // Validation & resource lifecycle
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',

  // Telemetry & MQTT ingestion
  TELEMETRY_VALIDATION_FAILED: 'TELEMETRY_VALIDATION_FAILED',
  MQTT_TOPIC_INVALID: 'MQTT_TOPIC_INVALID',

  // Notifications
  NOTIFICATION_DELIVERY_FAILED: 'NOTIFICATION_DELIVERY_FAILED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
