import { loadConfig } from '@repo/config';
import { closeDatabasePool, createDatabasePool } from '@repo/db';
import { createLogger } from '@repo/logger';
import { IoredisStreamDriver, PostgresTrackerRegistry } from '@repo/telemetry-pipeline';
import { Redis } from 'ioredis';
import { TelemetryIngestionService } from './service.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    service: `${config.app.serviceName}-telemetry-ingestion`,
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pgPool = createDatabasePool(config.database, {
    applicationName: 'safari-telemetry-ingestion',
  });

  const redis = new Redis(config.redis.url, {
    password: config.redis.password,
    tls: config.redis.tlsEnabled ? {} : undefined,
    maxRetriesPerRequest: 3,
  });

  const registry = new PostgresTrackerRegistry({
    pool: pgPool,
    pepper: config.security.apiKeyPepper,
  });
  const streamDriver = new IoredisStreamDriver(redis);
  const fullStreamKey = `${config.redis.keyPrefix}${config.telemetry.streamKey}`;

  const service = new TelemetryIngestionService({
    serviceName: `${config.app.serviceName}-telemetry-ingestion`,
    serviceVersion: config.app.serviceVersion,
    encryptionKeyHex: config.security.encryptionKey,
    streamKey: fullStreamKey,
    consumerGroup: config.telemetry.consumerGroup,
    streamMaxLen: config.telemetry.streamMaxLen,
    maxSpeedCapKmh: config.telemetry.maxSpeedKmh,
    queueCapacity: config.telemetry.queueCapacity,
    highWaterMark: config.telemetry.highWaterMark,
    batchSize: config.telemetry.batchSize,
    flushIntervalMs: config.telemetry.batchFlushMs,
    registry,
    streamDriver,
    logger,
    tcp: {
      enabled: true,
      host: config.telemetry.tcpHost,
      port: config.telemetry.tcpPort,
    },
    mqtt: {
      enabled: true,
      brokerUrl: config.mqtt.brokerUrl,
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientIdPrefix: config.mqtt.clientIdPrefix,
      topicPrefix: config.mqtt.topicPrefix,
      keepaliveSeconds: config.mqtt.keepaliveSeconds,
      reconnectPeriodMs: config.mqtt.reconnectPeriodMs,
    },
    diagnostics: {
      enabled: true,
      host: config.app.host,
      port: config.telemetry.httpPort,
    },
  });

  await service.start();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down telemetry ingestion service');
    try {
      await service.stop();
      await redis.quit();
      await closeDatabasePool(pgPool);
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during telemetry ingestion shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isDirectExecution) {
  void main();
}
