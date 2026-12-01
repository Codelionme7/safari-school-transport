import { Writable } from 'node:stream';
import { ConfigValidationError } from '@repo/errors';
import { createLogger } from '@repo/logger';
import { describe, expect, it } from 'vitest';
import {
  type DependencyProbe,
  deriveOverallStatus,
  parseHealthcheckArgs,
  runHealthcheck,
  withTimeout,
} from '../src/index.js';

function createValidEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    SERVICE_NAME: 'safari-school-transport',
    SERVICE_VERSION: '0.1.0',
    HOST: '0.0.0.0',
    PORT: '3000',
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
    JWT_SECRET: 'dev-only-jwt-secret-replace-before-staging-32chars',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    WEBHOOK_SIGNING_SECRET: 'dev-only-webhook-secret-replace-before-staging-32',
    API_KEY_PEPPER: 'dev-only-api-pepper-16',
    DATABASE_URL: 'postgresql://safari:safari_dev_pg_pass@localhost:5432/safari_transport',
    REDIS_URL: 'redis://:safari_dev_redis_pass@localhost:6379/0',
    REDIS_PASSWORD: 'safari_dev_redis_pass',
    MQTT_BROKER_URL: 'mqtt://localhost:1883',
    MQTT_USERNAME: 'safari_telemetry',
    MQTT_PASSWORD: 'safari_dev_mqtt_pass',
    SMS_PROVIDER: 'mock',
    SMS_API_KEY: 'dev-only-sms-key',
    SMS_API_SECRET: 'dev-only-sms-secret',
    SMS_SENDER_ID: 'SAFARIBUS',
    PUSH_PROVIDER: 'mock',
    PUSH_PROJECT_ID: 'safari-dev-push',
    PUSH_API_KEY: 'dev-only-push-key',
    PUSH_PRIVATE_KEY: 'dev-only-push-private-key',
  };
}

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  return createLogger({ service: 'healthcheck-test', destination: sink });
}

describe('@repo/healthcheck', () => {
  it('succeeds in static mode when config is valid', async () => {
    const report = await runHealthcheck({
      mode: 'static',
      env: createValidEnv(),
      logger: createSilentLogger(),
    });

    expect(report.status).toBe('ok');
    expect(report.dependencies).toHaveLength(1);
    expect(report.dependencies[0]?.name).toBe('config');
    expect(report.dependencies[0]?.status).toBe('up');
  });

  it('fails fast with ConfigValidationError when required env is missing', async () => {
    await expect(
      runHealthcheck({
        mode: 'static',
        env: {},
        logger: createSilentLogger(),
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);
  });

  it('aggregates live probe statuses into ok, degraded, and unhealthy', async () => {
    const upProbe: DependencyProbe = async () => ({
      name: 'postgres',
      status: 'up',
      latencyMs: 2.5,
    });
    const degradedProbe: DependencyProbe = async () => ({
      name: 'redis',
      status: 'degraded',
      latencyMs: 50,
      message: 'slow response',
    });
    const downProbe: DependencyProbe = async () => ({
      name: 'mqtt',
      status: 'down',
      latencyMs: 3000,
      message: 'connection refused',
    });

    const okReport = await runHealthcheck({
      mode: 'live',
      env: createValidEnv(),
      probes: [upProbe],
      logger: createSilentLogger(),
    });
    expect(okReport.status).toBe('ok');

    const degradedReport = await runHealthcheck({
      mode: 'live',
      env: createValidEnv(),
      probes: [upProbe, degradedProbe],
      logger: createSilentLogger(),
    });
    expect(degradedReport.status).toBe('degraded');

    const unhealthyReport = await runHealthcheck({
      mode: 'live',
      env: createValidEnv(),
      probes: [upProbe, degradedProbe, downProbe],
      logger: createSilentLogger(),
    });
    expect(unhealthyReport.status).toBe('unhealthy');
  });

  it('rejects slow operations via withTimeout and parses CLI arguments', async () => {
    await expect(withTimeout(new Promise(() => undefined), 20, 'slow probe')).rejects.toThrow(
      'slow probe timed out after 20ms',
    );

    expect(deriveOverallStatus([{ name: 'a', status: 'up', latencyMs: 1 }])).toBe('ok');
    expect(parseHealthcheckArgs(['--mode=static', '--env-file', '.env.example'])).toEqual({
      mode: 'static',
      envFilePath: '.env.example',
    });
  });
});
