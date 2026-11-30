import { AsyncLocalStorage } from 'node:async_hooks';

export interface LogContext {
  tenantId?: string;
  correlationId?: string;
  requestId?: string;
  actorId?: string;
  busId?: string;
  tripId?: string;
  component?: string;
}

const logContextStorage = new AsyncLocalStorage<LogContext>();

export function getLogContext(): LogContext {
  return logContextStorage.getStore() ?? {};
}

/**
 * Runs an operation with multi-tenant/correlation context bound to AsyncLocalStorage.
 */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  const parent = logContextStorage.getStore() ?? {};
  const merged: LogContext = { ...parent, ...context };
  return logContextStorage.run(merged, fn);
}
