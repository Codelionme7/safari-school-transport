import { z } from 'zod';

export const NodeEnvSchema = z.enum(['development', 'test', 'staging', 'production']);
export type NodeEnv = z.infer<typeof NodeEnvSchema>;

export const LogLevelSchema = z.enum([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const SmsProviderSchema = z.enum(['twilio', 'africas_talking', 'mock']);
export type SmsProvider = z.infer<typeof SmsProviderSchema>;

export const PushProviderSchema = z.enum(['fcm', 'apns', 'expo', 'mock']);
export type PushProvider = z.infer<typeof PushProviderSchema>;

const booleanEnvSchema = (defaultValue: boolean) =>
  z
    .string()
    .trim()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === '') {
        return defaultValue;
      }
      const normalized = val.toLowerCase();
      if (normalized === 'true' || normalized === '1') {
        return true;
      }
      if (normalized === 'false' || normalized === '0') {
        return false;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected a boolean string ("true", "false", "1", or "0")',
      });
      return z.NEVER;
    });

const intEnvSchema = (options: { min: number; max: number; defaultValue?: number }) => {
  const base = z.coerce.number().int().min(options.min).max(options.max);
  return options.defaultValue !== undefined ? base.default(options.defaultValue) : base;
};

function validateUrlWithProtocols(
  rawUrl: string,
  allowedProtocols: readonly string[],
  options: { requireCredentials?: boolean; requirePath?: boolean } = {},
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `Invalid URL format`;
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    return `URL protocol must be one of: ${allowedProtocols.join(', ')}`;
  }
  if (!parsed.hostname) {
    return 'URL must include a hostname';
  }
  if (options.requireCredentials && (!parsed.username || !parsed.password)) {
    return 'URL must include username and password credentials';
  }
  if (options.requirePath && (!parsed.pathname || parsed.pathname === '/')) {
    return 'URL must include a database name in the path';
  }
  return null;
}

const DatabaseUrlSchema = z
  .string()
  .trim()
  .min(1, 'DATABASE_URL is required')
  .superRefine((val, ctx) => {
    const error = validateUrlWithProtocols(val, ['postgresql:', 'postgres:'], {
      requireCredentials: true,
      requirePath: true,
    });
    if (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
    }
  });

const RedisUrlSchema = z
  .string()
  .trim()
  .min(1, 'REDIS_URL is required')
  .superRefine((val, ctx) => {
    const error = validateUrlWithProtocols(val, ['redis:', 'rediss:']);
    if (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
    }
  });

const MqttUrlSchema = z
  .string()
  .trim()
  .min(1, 'MQTT_BROKER_URL is required')
  .superRefine((val, ctx) => {
    const error = validateUrlWithProtocols(val, ['mqtt:', 'mqtts:', 'ws:', 'wss:']);
    if (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
    }
  });

const PLACEHOLDER_SECRET_MARKERS = ['dev-only', 'changeme', 'replace-me', 'default-secret'];

function containsPlaceholderMarker(secret: string): boolean {
  const lower = secret.toLowerCase();
  return PLACEHOLDER_SECRET_MARKERS.some((marker) => lower.includes(marker));
}

export const RawEnvSchema = z
  .object({
    // Runtime & service identity
    NODE_ENV: NodeEnvSchema.default('development'),
    SERVICE_NAME: z.string().trim().min(1).max(80).default('safari-school-transport'),
    SERVICE_VERSION: z.string().trim().min(1).max(32).default('0.1.0'),
    HOST: z.string().trim().min(1).default('0.0.0.0'),
    PORT: intEnvSchema({ min: 1, max: 65535, defaultValue: 3000 }),
    LOG_LEVEL: LogLevelSchema.default('info'),
    LOG_PRETTY: booleanEnvSchema(false),

    // Cryptographic & auth secrets (strictly required)
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    ENCRYPTION_KEY: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes)'),
    WEBHOOK_SIGNING_SECRET: z
      .string()
      .min(32, 'WEBHOOK_SIGNING_SECRET must be at least 32 characters'),
    API_KEY_PEPPER: z.string().min(16, 'API_KEY_PEPPER must be at least 16 characters'),

    // PostgreSQL + PostGIS (strictly required)
    DATABASE_URL: DatabaseUrlSchema,
    DATABASE_POOL_MIN: intEnvSchema({ min: 1, max: 100, defaultValue: 2 }),
    DATABASE_POOL_MAX: intEnvSchema({ min: 1, max: 200, defaultValue: 10 }),
    DATABASE_SSL: booleanEnvSchema(false),
    DATABASE_STATEMENT_TIMEOUT_MS: intEnvSchema({ min: 500, max: 120000, defaultValue: 10000 }),

    // Redis (strictly required)
    REDIS_URL: RedisUrlSchema,
    REDIS_PASSWORD: z.string().min(1, 'REDIS_PASSWORD is required'),
    REDIS_KEY_PREFIX: z.string().trim().min(1).max(64).default('safari:'),
    REDIS_TLS_ENABLED: booleanEnvSchema(false),

    // MQTT broker (strictly required)
    MQTT_BROKER_URL: MqttUrlSchema,
    MQTT_USERNAME: z.string().trim().min(1, 'MQTT_USERNAME is required'),
    MQTT_PASSWORD: z.string().min(1, 'MQTT_PASSWORD is required'),
    MQTT_CLIENT_ID_PREFIX: z.string().trim().min(1).max(48).default('safari-backend'),
    MQTT_TOPIC_PREFIX: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/, 'MQTT_TOPIC_PREFIX must be a clean topic path')
      .default('safari/v1'),
    MQTT_KEEPALIVE_SECONDS: intEnvSchema({ min: 5, max: 300, defaultValue: 30 }),
    MQTT_RECONNECT_PERIOD_MS: intEnvSchema({ min: 250, max: 60000, defaultValue: 2000 }),

    // SMS notification provider (strictly required)
    SMS_PROVIDER: SmsProviderSchema,
    SMS_API_KEY: z.string().min(1, 'SMS_API_KEY is required'),
    SMS_API_SECRET: z.string().min(1, 'SMS_API_SECRET is required'),
    SMS_SENDER_ID: z.string().trim().min(3).max(20),

    // Push notification provider (strictly required)
    PUSH_PROVIDER: PushProviderSchema,
    PUSH_PROJECT_ID: z.string().trim().min(1, 'PUSH_PROJECT_ID is required'),
    PUSH_API_KEY: z.string().min(1, 'PUSH_API_KEY is required'),
    PUSH_PRIVATE_KEY: z.string().min(1, 'PUSH_PRIVATE_KEY is required'),

    // Telemetry & healthcheck settings
    TELEMETRY_MAX_SPEED_KMH: z.coerce.number().finite().min(20).max(240).default(120),
    TELEMETRY_OFFLINE_THRESHOLD_SECONDS: intEnvSchema({ min: 15, max: 3600, defaultValue: 90 }),
    TELEMETRY_TCP_HOST: z.string().trim().min(1).default('0.0.0.0'),
    TELEMETRY_TCP_PORT: intEnvSchema({ min: 1, max: 65535, defaultValue: 7070 }),
    TELEMETRY_HTTP_PORT: intEnvSchema({ min: 1, max: 65535, defaultValue: 3005 }),
    TELEMETRY_STREAM_KEY: z.string().trim().min(1).max(128).default('telemetry:normalized'),
    TELEMETRY_DLQ_STREAM_KEY: z.string().trim().min(1).max(128).default('telemetry:dlq'),
    TELEMETRY_CONSUMER_GROUP: z.string().trim().min(1).max(64).default('telemetry-processors'),
    TELEMETRY_STREAM_MAX_LEN: intEnvSchema({ min: 100, max: 10000000, defaultValue: 100000 }),
    TELEMETRY_QUEUE_CAPACITY: intEnvSchema({ min: 64, max: 500000, defaultValue: 8192 }),
    TELEMETRY_HIGH_WATER_MARK: intEnvSchema({ min: 32, max: 500000, defaultValue: 4096 }),
    TELEMETRY_BATCH_SIZE: intEnvSchema({ min: 1, max: 2000, defaultValue: 100 }),
    TELEMETRY_BATCH_FLUSH_MS: intEnvSchema({ min: 5, max: 5000, defaultValue: 25 }),
    TELEMETRY_PEL_IDLE_MS: intEnvSchema({ min: 100, max: 600000, defaultValue: 30000 }),
    TELEMETRY_MAX_DELIVERY_ATTEMPTS: intEnvSchema({ min: 1, max: 50, defaultValue: 5 }),
    HEALTHCHECK_TIMEOUT_MS: intEnvSchema({ min: 250, max: 30000, defaultValue: 3000 }),

    // API Gateway & OAuth2/JWT settings
    CORS_ALLOWED_ORIGINS: z
      .string()
      .trim()
      .min(1)
      .default('http://localhost:3000,http://localhost:5173'),
    JWT_ACCESS_TTL_SECONDS: intEnvSchema({ min: 60, max: 3600, defaultValue: 900 }),
    JWT_REFRESH_TTL_DAYS: intEnvSchema({ min: 1, max: 90, defaultValue: 14 }),
    RATE_LIMIT_MAX_PER_MINUTE: intEnvSchema({ min: 10, max: 10000, defaultValue: 120 }),
    AUTH_RATE_LIMIT_MAX_PER_MINUTE: intEnvSchema({ min: 3, max: 500, defaultValue: 15 }),

    // Step 5 Geospatial Engine & Journey State Machine settings
    JOURNEY_CORRIDOR_BUFFER_METERS: z.coerce.number().finite().min(20).max(10000).default(250),
    JOURNEY_DEVIATION_CONSECUTIVE_POINTS: intEnvSchema({ min: 1, max: 25, defaultValue: 3 }),
    JOURNEY_APPROACHING_RADIUS_METERS: z.coerce.number().finite().min(80).max(5000).default(600),
    JOURNEY_HYSTERESIS_EXIT_FACTOR: z.coerce.number().finite().min(1.05).max(3).default(1.35),
    JOURNEY_STOP_MIN_DWELL_SECONDS: intEnvSchema({ min: 0, max: 600, defaultValue: 10 }),
    JOURNEY_DELAY_THRESHOLD_MINUTES: intEnvSchema({ min: 1, max: 180, defaultValue: 10 }),
    JOURNEY_GPS_LOSS_TIMEOUT_SECONDS: intEnvSchema({ min: 15, max: 3600, defaultValue: 90 }),
    JOURNEY_NOTIFICATION_STREAM_KEY: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .default('notifications:domain-events'),
    JOURNEY_WORKER_CONSUMER_GROUP: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default('journey-engine-workers'),

    // Step 6 Attendant Boarding Offline Sync & Notification Dispatcher settings
    NOTIFICATION_CONSUMER_GROUP: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default('notification-dispatchers'),
    NOTIFICATION_DLQ_STREAM_KEY: z.string().trim().min(1).max(128).default('notifications:dlq'),
    NOTIFICATION_PUSH_ACK_TIMEOUT_MS: intEnvSchema({ min: 50, max: 300000, defaultValue: 15000 }),
    NOTIFICATION_DEDUP_TTL_SECONDS: intEnvSchema({ min: 10, max: 604800, defaultValue: 3600 }),
    NOTIFICATION_RATE_LIMIT_MAX_PER_WINDOW: intEnvSchema({ min: 1, max: 500, defaultValue: 5 }),
    NOTIFICATION_RATE_LIMIT_WINDOW_SECONDS: intEnvSchema({
      min: 10,
      max: 86400,
      defaultValue: 300,
    }),
    NOTIFICATION_DEFAULT_QUIET_START: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .default('21:00'),
    NOTIFICATION_DEFAULT_QUIET_END: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .default('06:00'),
    BOARDING_MAX_FUTURE_SKEW_SECONDS: intEnvSchema({ min: 10, max: 3600, defaultValue: 300 }),
  })
  .superRefine((env, ctx) => {
    if (env.DATABASE_POOL_MAX < env.DATABASE_POOL_MIN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_POOL_MAX'],
        message: 'DATABASE_POOL_MAX must be greater than or equal to DATABASE_POOL_MIN',
      });
    }

    if (env.TELEMETRY_HIGH_WATER_MARK > env.TELEMETRY_QUEUE_CAPACITY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TELEMETRY_HIGH_WATER_MARK'],
        message: 'TELEMETRY_HIGH_WATER_MARK must be less than or equal to TELEMETRY_QUEUE_CAPACITY',
      });
    }

    if (env.NODE_ENV === 'production') {
      if (env.SMS_PROVIDER === 'mock') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMS_PROVIDER'],
          message: 'SMS_PROVIDER="mock" is forbidden in production',
        });
      }
      if (env.PUSH_PROVIDER === 'mock') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PUSH_PROVIDER'],
          message: 'PUSH_PROVIDER="mock" is forbidden in production',
        });
      }
      const origins = env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim());
      if (origins.includes('*')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ALLOWED_ORIGINS'],
          message: 'Wildcard "*" CORS origin is forbidden in production',
        });
      }
    }

    if (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') {
      const secretKeys = [
        ['JWT_SECRET', env.JWT_SECRET],
        ['WEBHOOK_SIGNING_SECRET', env.WEBHOOK_SIGNING_SECRET],
        ['API_KEY_PEPPER', env.API_KEY_PEPPER],
        ['SMS_API_KEY', env.SMS_API_KEY],
        ['SMS_API_SECRET', env.SMS_API_SECRET],
        ['PUSH_API_KEY', env.PUSH_API_KEY],
        ['PUSH_PRIVATE_KEY', env.PUSH_PRIVATE_KEY],
      ] as const;

      for (const [key, value] of secretKeys) {
        if (containsPlaceholderMarker(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} contains a development placeholder and must be rotated for ${env.NODE_ENV}`,
          });
        }
      }
    }
  });

export type RawEnv = z.infer<typeof RawEnvSchema>;

export interface AppConfig {
  readonly app: {
    readonly env: NodeEnv;
    readonly serviceName: string;
    readonly serviceVersion: string;
    readonly host: string;
    readonly port: number;
    readonly logLevel: LogLevel;
    readonly logPretty: boolean;
  };
  readonly security: {
    readonly jwtSecret: string;
    readonly encryptionKey: string;
    readonly webhookSigningSecret: string;
    readonly apiKeyPepper: string;
  };
  readonly database: {
    readonly url: string;
    readonly poolMin: number;
    readonly poolMax: number;
    readonly ssl: boolean;
    readonly statementTimeoutMs: number;
  };
  readonly redis: {
    readonly url: string;
    readonly password: string;
    readonly keyPrefix: string;
    readonly tlsEnabled: boolean;
  };
  readonly mqtt: {
    readonly brokerUrl: string;
    readonly username: string;
    readonly password: string;
    readonly clientIdPrefix: string;
    readonly topicPrefix: string;
    readonly keepaliveSeconds: number;
    readonly reconnectPeriodMs: number;
  };
  readonly sms: {
    readonly provider: SmsProvider;
    readonly apiKey: string;
    readonly apiSecret: string;
    readonly senderId: string;
  };
  readonly push: {
    readonly provider: PushProvider;
    readonly projectId: string;
    readonly apiKey: string;
    readonly privateKey: string;
  };
  readonly telemetry: {
    readonly maxSpeedKmh: number;
    readonly offlineThresholdSeconds: number;
    readonly tcpHost: string;
    readonly tcpPort: number;
    readonly httpPort: number;
    readonly streamKey: string;
    readonly dlqStreamKey: string;
    readonly consumerGroup: string;
    readonly streamMaxLen: number;
    readonly queueCapacity: number;
    readonly highWaterMark: number;
    readonly batchSize: number;
    readonly batchFlushMs: number;
    readonly pelIdleMs: number;
    readonly maxDeliveryAttempts: number;
  };
  readonly healthcheck: {
    readonly timeoutMs: number;
  };
  readonly api: {
    readonly corsAllowedOrigins: readonly string[];
    readonly jwtAccessTtlSeconds: number;
    readonly jwtRefreshTtlDays: number;
    readonly rateLimitMaxPerMinute: number;
    readonly authRateLimitMaxPerMinute: number;
  };
  readonly journey: {
    readonly corridorBufferMeters: number;
    readonly deviationConsecutivePoints: number;
    readonly approachingRadiusMeters: number;
    readonly hysteresisExitFactor: number;
    readonly stopMinDwellSeconds: number;
    readonly delayThresholdMinutes: number;
    readonly gpsLossTimeoutSeconds: number;
    readonly notificationStreamKey: string;
    readonly workerConsumerGroup: string;
  };
  readonly notifications: {
    readonly consumerGroup: string;
    readonly dlqStreamKey: string;
    readonly pushAckTimeoutMs: number;
    readonly dedupTtlSeconds: number;
    readonly rateLimitMaxPerWindow: number;
    readonly rateLimitWindowSeconds: number;
    readonly defaultQuietStart: string;
    readonly defaultQuietEnd: string;
    readonly boardingMaxFutureSkewSeconds: number;
  };
}
