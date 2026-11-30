import { loadConfig } from '@repo/config';
import { createLogger, type AppLogger } from '@repo/logger';
import {
  type DependencyCheckResult,
  type HealthCheckResponse,
  HealthCheckResponseSchema,
  type OverallHealthStatus,
} from '@repo/types';
import { DEFAULT_LIVE_PROBES, type DependencyProbe } from './probes.js';

export type HealthcheckMode = 'live' | 'static';

export interface RunHealthcheckOptions {
  readonly mode?: HealthcheckMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly envFilePath?: string;
  readonly probes?: readonly DependencyProbe[];
  readonly logger?: AppLogger;
}

export function deriveOverallStatus(
  dependencies: readonly DependencyCheckResult[],
): OverallHealthStatus {
  if (dependencies.some((dep) => dep.status === 'down')) {
    return 'unhealthy';
  }
  if (dependencies.some((dep) => dep.status === 'degraded')) {
    return 'degraded';
  }
  return 'ok';
}

/**
 * Validates runtime configuration and optionally probes PostgreSQL, Redis, and MQTT.
 */
export async function runHealthcheck(
  options: RunHealthcheckOptions = {},
): Promise<HealthCheckResponse> {
  const mode = options.mode ?? 'live';
  const config = loadConfig({
    env: options.env,
    envFilePath: options.envFilePath,
  });

  const logger =
    options.logger ??
    createLogger({
      service: 'healthcheck',
      version: config.app.serviceVersion,
      env: config.app.env,
      level: config.app.logLevel,
      pretty: config.app.logPretty,
    });

  const configCheck: DependencyCheckResult = {
    name: 'config',
    status: 'up',
    latencyMs: 0,
    message: 'Environment variables validated',
  };

  let dependencies: DependencyCheckResult[] = [configCheck];

  if (mode === 'live') {
    const probes = options.probes ?? DEFAULT_LIVE_PROBES;
    const probeResults = await Promise.all(probes.map((probe) => probe(config)));
    dependencies = [configCheck, ...probeResults];
  }

  const response = HealthCheckResponseSchema.parse({
    status: deriveOverallStatus(dependencies),
    service: config.app.serviceName,
    version: config.app.serviceVersion,
    checkedAt: new Date().toISOString(),
    uptimeSeconds: Number(process.uptime().toFixed(2)),
    dependencies,
  });

  if (response.status === 'unhealthy') {
    logger.error({ health: response }, 'Platform healthcheck failed');
  } else {
    logger.info({ health: response }, 'Platform healthcheck passed');
  }

  return response;
}
