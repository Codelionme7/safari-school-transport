import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigValidationError } from '@repo/errors';
import { describe, expect, it } from 'vitest';
import {
  getRedactedConfigSnapshot,
  loadConfig,
  parseConfig,
  parseEnvFileContent,
  redactUrlCredentials,
} from '../src/index.js';

function createValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string> = {
    NODE_ENV: 'development',
    SERVICE_NAME: 'telemetry-worker',
    SERVICE_VERSION: '0.1.0',
    HOST: '0.0.0.0',
    PORT: '4000',
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
    JWT_SECRET: 'dev-only-jwt-secret-replace-before-staging-32chars',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    WEBHOOK_SIGNING_SECRET: 'dev-only-webhook-secret-replace-before-staging-32',
    API_KEY_PEPPER: 'dev-only-api-pepper-16',
    DATABASE_URL: 'postgresql://safari:safari_pg_secret@localhost:5432/safari_transport',
    DATABASE_POOL_MIN: '2',
    DATABASE_POOL_MAX: '10',
    DATABASE_SSL: 'false',
    DATABASE_STATEMENT_TIMEOUT_MS: '10000',
    REDIS_URL: 'redis://:safari_redis_secret@localhost:6379/0',
    REDIS_PASSWORD: 'safari_redis_secret',
    REDIS_KEY_PREFIX: 'safari:',
    REDIS_TLS_ENABLED: 'false',
    MQTT_BROKER_URL: 'mqtt://localhost:1883',
    MQTT_USERNAME: 'safari_telemetry',
    MQTT_PASSWORD: 'safari_mqtt_secret',
    MQTT_CLIENT_ID_PREFIX: 'safari-backend',
    MQTT_TOPIC_PREFIX: 'safari/v1',
    MQTT_KEEPALIVE_SECONDS: '30',
    MQTT_RECONNECT_PERIOD_MS: '2000',
    SMS_PROVIDER: 'mock',
    SMS_API_KEY: 'dev-only-sms-key',
    SMS_API_SECRET: 'dev-only-sms-secret',
    SMS_SENDER_ID: 'SAFARIBUS',
    PUSH_PROVIDER: 'mock',
    PUSH_PROJECT_ID: 'safari-dev-push',
    PUSH_API_KEY: 'dev-only-push-key',
    PUSH_PRIVATE_KEY: 'dev-only-push-private-key',
    TELEMETRY_MAX_SPEED_KMH: '120',
    TELEMETRY_OFFLINE_THRESHOLD_SECONDS: '90',
    HEALTHCHECK_TIMEOUT_MS: '3000',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }

  return base;
}

describe('@repo/config', () => {
  it('parses valid environment variables into a deeply frozen AppConfig', () => {
    const config = parseConfig(createValidEnv());

    expect(config.app.env).toBe('development');
    expect(config.app.port).toBe(4000);
    expect(config.database.poolMax).toBe(10);
    expect(config.mqtt.topicPrefix).toBe('safari/v1');
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.security)).toBe(true);
    expect(Object.isFrozen(config.database)).toBe(true);
  });

  it('fails fast with ConfigValidationError when required secrets or connection strings are missing', () => {
    const requiredKeys = [
      'JWT_SECRET',
      'ENCRYPTION_KEY',
      'WEBHOOK_SIGNING_SECRET',
      'API_KEY_PEPPER',
      'DATABASE_URL',
      'REDIS_URL',
      'REDIS_PASSWORD',
      'MQTT_BROKER_URL',
      'MQTT_USERNAME',
      'MQTT_PASSWORD',
      'SMS_PROVIDER',
      'SMS_API_KEY',
      'SMS_API_SECRET',
      'SMS_SENDER_ID',
      'PUSH_PROVIDER',
      'PUSH_PROJECT_ID',
      'PUSH_API_KEY',
      'PUSH_PRIVATE_KEY',
    ] as const;

    for (const key of requiredKeys) {
      let caught: unknown;
      try {
        parseConfig(createValidEnv({ [key]: undefined }));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigValidationError);
      const configErr = caught as ConfigValidationError;
      expect(configErr.invalidKeys).toContain(key);
    }
  });

  it('never leaks raw secret values inside ConfigValidationError or redacted snapshots', () => {
    const weakSecret = 'short-leaked-secret-value';
    let caught: unknown;
    try {
      parseConfig(createValidEnv({ JWT_SECRET: weakSecret }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    expect(JSON.stringify((caught as ConfigValidationError).toJSON())).not.toContain(weakSecret);

    const validConfig = parseConfig(createValidEnv());
    const snapshotJson = JSON.stringify(getRedactedConfigSnapshot(validConfig));
    expect(snapshotJson).not.toContain(validConfig.security.jwtSecret);
    expect(snapshotJson).not.toContain(validConfig.security.encryptionKey);
    expect(snapshotJson).not.toContain(validConfig.redis.password);
    expect(snapshotJson).not.toContain(validConfig.mqtt.password);
    expect(snapshotJson).not.toContain('safari_pg_secret');
    expect(snapshotJson).toContain('[REDACTED]');
    expect(redactUrlCredentials('postgresql://user:pass@localhost:5432/db')).toBe(
      'postgresql://***:***@localhost:5432/db',
    );
  });

  it('rejects mock providers and dev-only placeholder secrets in production', () => {
    expect(() =>
      parseConfig(
        createValidEnv({
          NODE_ENV: 'production',
          SMS_PROVIDER: 'mock',
          PUSH_PROVIDER: 'fcm',
          JWT_SECRET: 'prod-real-jwt-secret-with-high-entropy-64-characters-xyz',
          WEBHOOK_SIGNING_SECRET: 'prod-real-webhook-secret-with-high-entropy-64-chars',
          API_KEY_PEPPER: 'prod-real-pepper-value-1234',
          SMS_API_KEY: 'prod-twilio-key',
          SMS_API_SECRET: 'prod-twilio-secret',
          PUSH_API_KEY: 'prod-fcm-key',
          PUSH_PRIVATE_KEY: 'prod-fcm-private-key',
        }),
      ),
    ).toThrow(ConfigValidationError);

    expect(() =>
      parseConfig(
        createValidEnv({
          NODE_ENV: 'production',
          SMS_PROVIDER: 'twilio',
          PUSH_PROVIDER: 'fcm',
        }),
      ),
    ).toThrow(ConfigValidationError);
  });

  it('rejects DATABASE_POOL_MAX < DATABASE_POOL_MIN and invalid boolean strings', () => {
    expect(() =>
      parseConfig(
        createValidEnv({
          DATABASE_POOL_MIN: '10',
          DATABASE_POOL_MAX: '5',
        }),
      ),
    ).toThrow(ConfigValidationError);

    expect(() =>
      parseConfig(
        createValidEnv({
          DATABASE_SSL: 'maybe',
        }),
      ),
    ).toThrow(ConfigValidationError);
  });

  it('parses .env files and gives explicit env precedence over file values', () => {
    const parsed = parseEnvFileContent(
      [
        '# comment',
        'export NODE_ENV=test',
        'PORT=4500 # inline comment',
        'SMS_SENDER_ID="SAFARIBUS"',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      NODE_ENV: 'test',
      PORT: '4500',
      SMS_SENDER_ID: 'SAFARIBUS',
    });

    const tempDir = mkdtempSync(join(tmpdir(), 'safari-config-test-'));
    try {
      const envPath = join(tempDir, '.env');
      const entries = Object.entries(createValidEnv({ PORT: '4500' }))
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');
      writeFileSync(envPath, entries, 'utf8');

      const config = loadConfig({
        envFilePath: envPath,
        env: { PORT: '5555' },
      });
      expect(config.app.port).toBe(5555);
      expect(config.app.serviceName).toBe('telemetry-worker');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
