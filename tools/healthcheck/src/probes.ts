import { performance } from 'node:perf_hooks';
import type { AppConfig } from '@repo/config';
import type { DependencyCheckResult } from '@repo/types';
import { Redis } from 'ioredis';
import { connect as connectMqtt } from 'mqtt';
import { Client as PgClient } from 'pg';

export type DependencyProbe = (config: AppConfig) => Promise<DependencyCheckResult>;

export function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export async function probePostgres(config: AppConfig): Promise<DependencyCheckResult> {
  const startedAt = performance.now();
  const client = new PgClient({
    connectionString: config.database.url,
    connectionTimeoutMillis: config.healthcheck.timeoutMs,
    statement_timeout: config.healthcheck.timeoutMs,
    ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
  });

  try {
    await withTimeout(
      (async () => {
        await client.connect();
        const res = await client.query<{ postgis_version: string }>(
          'SELECT PostGIS_Version() AS postgis_version',
        );
        return res.rows[0]?.postgis_version ?? 'unknown';
      })(),
      config.healthcheck.timeoutMs,
      'postgres healthcheck',
    );

    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'postgres',
      status: 'up',
      latencyMs,
      message: 'PostgreSQL + PostGIS reachable',
    };
  } catch (error) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'postgres',
      status: 'down',
      latencyMs,
      message: getErrorMessage(error),
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function probeRedis(config: AppConfig): Promise<DependencyCheckResult> {
  const startedAt = performance.now();
  const redis = new Redis(config.redis.url, {
    password: config.redis.password,
    connectTimeout: config.healthcheck.timeoutMs,
    maxRetriesPerRequest: 0,
    lazyConnect: true,
    tls: config.redis.tlsEnabled ? {} : undefined,
  });

  try {
    const pong = await withTimeout(
      (async () => {
        await redis.connect();
        return redis.ping();
      })(),
      config.healthcheck.timeoutMs,
      'redis healthcheck',
    );

    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'redis',
      status: pong === 'PONG' ? 'up' : 'degraded',
      latencyMs,
      message: pong === 'PONG' ? 'Redis PING succeeded' : `Unexpected PING response: ${pong}`,
    };
  } catch (error) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'redis',
      status: 'down',
      latencyMs,
      message: getErrorMessage(error),
    };
  } finally {
    redis.disconnect();
  }
}

export async function probeMqtt(config: AppConfig): Promise<DependencyCheckResult> {
  const startedAt = performance.now();
  const clientId = `${config.mqtt.clientIdPrefix}-hc-${process.pid}`;

  const client = connectMqtt(config.mqtt.brokerUrl, {
    clientId,
    username: config.mqtt.username,
    password: config.mqtt.password,
    connectTimeout: config.healthcheck.timeoutMs,
    reconnectPeriod: 0,
    clean: true,
  });

  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('error', (err) => reject(err));
      }),
      config.healthcheck.timeoutMs,
      'mqtt healthcheck',
    );

    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'mqtt',
      status: 'up',
      latencyMs,
      message: 'MQTT broker handshake succeeded',
    };
  } catch (error) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      name: 'mqtt',
      status: 'down',
      latencyMs,
      message: getErrorMessage(error),
    };
  } finally {
    await client.endAsync(true).catch(() => undefined);
  }
}

export const DEFAULT_LIVE_PROBES: readonly DependencyProbe[] = [
  probePostgres,
  probeRedis,
  probeMqtt,
];
