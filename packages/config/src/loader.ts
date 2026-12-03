import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ConfigValidationError } from '@repo/errors';
import { type AppConfig, RawEnvSchema, type RawEnv } from './schema.js';

function findDefaultEnvFile(startDir: string): string | null {
  let current = resolve(startDir);
  for (let depth = 0; depth < 6; depth++) {
    const candidate = resolve(current, '.env');
    if (existsSync(candidate)) {
      return candidate;
    }
    if (existsSync(resolve(current, 'pnpm-workspace.yaml'))) {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== null && typeof prop === 'object' && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
}

/**
 * Parses a `.env` file without mutating `process.env`.
 */
export function parseEnvFileContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    let value = withoutExport.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
      }
    } else {
      const inlineCommentIdx = value.indexOf(' #');
      if (inlineCommentIdx !== -1) {
        value = value.slice(0, inlineCommentIdx).trim();
      }
    }

    if (key) {
      result[key] = value;
    }
  }

  return result;
}

function toAppConfig(raw: RawEnv): AppConfig {
  return deepFreeze({
    app: {
      env: raw.NODE_ENV,
      serviceName: raw.SERVICE_NAME,
      serviceVersion: raw.SERVICE_VERSION,
      host: raw.HOST,
      port: raw.PORT,
      logLevel: raw.LOG_LEVEL,
      logPretty: raw.LOG_PRETTY,
    },
    security: {
      jwtSecret: raw.JWT_SECRET,
      encryptionKey: raw.ENCRYPTION_KEY,
      webhookSigningSecret: raw.WEBHOOK_SIGNING_SECRET,
      apiKeyPepper: raw.API_KEY_PEPPER,
    },
    database: {
      url: raw.DATABASE_URL,
      poolMin: raw.DATABASE_POOL_MIN,
      poolMax: raw.DATABASE_POOL_MAX,
      ssl: raw.DATABASE_SSL,
      statementTimeoutMs: raw.DATABASE_STATEMENT_TIMEOUT_MS,
    },
    redis: {
      url: raw.REDIS_URL,
      password: raw.REDIS_PASSWORD,
      keyPrefix: raw.REDIS_KEY_PREFIX,
      tlsEnabled: raw.REDIS_TLS_ENABLED,
    },
    mqtt: {
      brokerUrl: raw.MQTT_BROKER_URL,
      username: raw.MQTT_USERNAME,
      password: raw.MQTT_PASSWORD,
      clientIdPrefix: raw.MQTT_CLIENT_ID_PREFIX,
      topicPrefix: raw.MQTT_TOPIC_PREFIX,
      keepaliveSeconds: raw.MQTT_KEEPALIVE_SECONDS,
      reconnectPeriodMs: raw.MQTT_RECONNECT_PERIOD_MS,
    },
    sms: {
      provider: raw.SMS_PROVIDER,
      apiKey: raw.SMS_API_KEY,
      apiSecret: raw.SMS_API_SECRET,
      senderId: raw.SMS_SENDER_ID,
    },
    push: {
      provider: raw.PUSH_PROVIDER,
      projectId: raw.PUSH_PROJECT_ID,
      apiKey: raw.PUSH_API_KEY,
      privateKey: raw.PUSH_PRIVATE_KEY,
    },
    telemetry: {
      maxSpeedKmh: raw.TELEMETRY_MAX_SPEED_KMH,
      offlineThresholdSeconds: raw.TELEMETRY_OFFLINE_THRESHOLD_SECONDS,
      tcpHost: raw.TELEMETRY_TCP_HOST,
      tcpPort: raw.TELEMETRY_TCP_PORT,
      httpPort: raw.TELEMETRY_HTTP_PORT,
      streamKey: raw.TELEMETRY_STREAM_KEY,
      dlqStreamKey: raw.TELEMETRY_DLQ_STREAM_KEY,
      consumerGroup: raw.TELEMETRY_CONSUMER_GROUP,
      streamMaxLen: raw.TELEMETRY_STREAM_MAX_LEN,
      queueCapacity: raw.TELEMETRY_QUEUE_CAPACITY,
      highWaterMark: raw.TELEMETRY_HIGH_WATER_MARK,
      batchSize: raw.TELEMETRY_BATCH_SIZE,
      batchFlushMs: raw.TELEMETRY_BATCH_FLUSH_MS,
      pelIdleMs: raw.TELEMETRY_PEL_IDLE_MS,
      maxDeliveryAttempts: raw.TELEMETRY_MAX_DELIVERY_ATTEMPTS,
    },
    healthcheck: {
      timeoutMs: raw.HEALTHCHECK_TIMEOUT_MS,
    },
    api: {
      corsAllowedOrigins: raw.CORS_ALLOWED_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
      jwtAccessTtlSeconds: raw.JWT_ACCESS_TTL_SECONDS,
      jwtRefreshTtlDays: raw.JWT_REFRESH_TTL_DAYS,
      rateLimitMaxPerMinute: raw.RATE_LIMIT_MAX_PER_MINUTE,
      authRateLimitMaxPerMinute: raw.AUTH_RATE_LIMIT_MAX_PER_MINUTE,
    },
    journey: {
      corridorBufferMeters: raw.JOURNEY_CORRIDOR_BUFFER_METERS,
      deviationConsecutivePoints: raw.JOURNEY_DEVIATION_CONSECUTIVE_POINTS,
      approachingRadiusMeters: raw.JOURNEY_APPROACHING_RADIUS_METERS,
      hysteresisExitFactor: raw.JOURNEY_HYSTERESIS_EXIT_FACTOR,
      stopMinDwellSeconds: raw.JOURNEY_STOP_MIN_DWELL_SECONDS,
      delayThresholdMinutes: raw.JOURNEY_DELAY_THRESHOLD_MINUTES,
      gpsLossTimeoutSeconds: raw.JOURNEY_GPS_LOSS_TIMEOUT_SECONDS,
      notificationStreamKey: raw.JOURNEY_NOTIFICATION_STREAM_KEY,
      workerConsumerGroup: raw.JOURNEY_WORKER_CONSUMER_GROUP,
    },
    notifications: {
      consumerGroup: raw.NOTIFICATION_CONSUMER_GROUP,
      dlqStreamKey: raw.NOTIFICATION_DLQ_STREAM_KEY,
      pushAckTimeoutMs: raw.NOTIFICATION_PUSH_ACK_TIMEOUT_MS,
      dedupTtlSeconds: raw.NOTIFICATION_DEDUP_TTL_SECONDS,
      rateLimitMaxPerWindow: raw.NOTIFICATION_RATE_LIMIT_MAX_PER_WINDOW,
      rateLimitWindowSeconds: raw.NOTIFICATION_RATE_LIMIT_WINDOW_SECONDS,
      defaultQuietStart: raw.NOTIFICATION_DEFAULT_QUIET_START,
      defaultQuietEnd: raw.NOTIFICATION_DEFAULT_QUIET_END,
      boardingMaxFutureSkewSeconds: raw.BOARDING_MAX_FUTURE_SKEW_SECONDS,
    },
  });
}

/**
 * Validates and builds an immutable AppConfig from an environment dictionary.
 * Throws ConfigValidationError immediately on missing or malformed values.
 */
export function parseConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = RawEnvSchema.safeParse(env);
  if (!result.success) {
    throw ConfigValidationError.fromZodError(result.error);
  }
  return toAppConfig(result.data);
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
}

/**
 * Loads configuration from an optional `.env` file (process environment takes precedence)
 * and fails fast with ConfigValidationError if any required variable is missing or invalid.
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const baseEnv = options.env ?? process.env;
  const candidatePath = options.envFilePath
    ? resolve(options.envFilePath)
    : options.env === undefined
      ? findDefaultEnvFile(process.cwd())
      : null;

  let fileVars: Record<string, string> = {};
  if (candidatePath !== null && existsSync(candidatePath)) {
    const content = readFileSync(candidatePath, 'utf8');
    fileVars = parseEnvFileContent(content);
  } else if (options.envFilePath !== undefined) {
    throw new ConfigValidationError(`Environment file not found at "${options.envFilePath}"`, [
      'envFilePath',
    ]);
  }

  const merged: NodeJS.ProcessEnv = { ...fileVars };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  return parseConfig(merged);
}

export function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    return '[REDACTED_URL]';
  }
}

/**
 * Returns a safe diagnostics snapshot with all secrets and credentials masked.
 */
export function getRedactedConfigSnapshot(config: AppConfig): Record<string, unknown> {
  return {
    app: config.app,
    security: {
      jwtSecret: '[REDACTED]',
      encryptionKey: '[REDACTED]',
      webhookSigningSecret: '[REDACTED]',
      apiKeyPepper: '[REDACTED]',
    },
    database: {
      url: redactUrlCredentials(config.database.url),
      poolMin: config.database.poolMin,
      poolMax: config.database.poolMax,
      ssl: config.database.ssl,
      statementTimeoutMs: config.database.statementTimeoutMs,
    },
    redis: {
      url: redactUrlCredentials(config.redis.url),
      password: '[REDACTED]',
      keyPrefix: config.redis.keyPrefix,
      tlsEnabled: config.redis.tlsEnabled,
    },
    mqtt: {
      brokerUrl: redactUrlCredentials(config.mqtt.brokerUrl),
      username: config.mqtt.username,
      password: '[REDACTED]',
      clientIdPrefix: config.mqtt.clientIdPrefix,
      topicPrefix: config.mqtt.topicPrefix,
      keepaliveSeconds: config.mqtt.keepaliveSeconds,
      reconnectPeriodMs: config.mqtt.reconnectPeriodMs,
    },
    sms: {
      provider: config.sms.provider,
      apiKey: '[REDACTED]',
      apiSecret: '[REDACTED]',
      senderId: config.sms.senderId,
    },
    push: {
      provider: config.push.provider,
      projectId: config.push.projectId,
      apiKey: '[REDACTED]',
      privateKey: '[REDACTED]',
    },
    telemetry: config.telemetry,
    healthcheck: config.healthcheck,
    api: config.api,
    journey: config.journey,
    notifications: config.notifications,
  };
}
