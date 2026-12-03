import { loadConfig } from '@repo/config';
import { closeDatabasePool, createDatabasePool } from '@repo/db';
import { createLogger } from '@repo/logger';
import { IoredisStreamDriver } from '@repo/telemetry-pipeline';
import { Redis } from 'ioredis';
import { RedisStreamDomainEventPublisher } from './event-publisher.js';
import { PostgresJourneyRepository } from './journey-repository.js';
import { JourneyWorkerService } from './worker-service.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    service: `${config.app.serviceName}-journey-worker`,
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pgPool = createDatabasePool(config.database, {
    applicationName: 'safari-journey-worker',
  });

  const redis = new Redis(config.redis.url, {
    password: config.redis.password,
    tls: config.redis.tlsEnabled ? {} : undefined,
    maxRetriesPerRequest: 3,
  });

  const streamDriver = new IoredisStreamDriver(redis);
  const repository = new PostgresJourneyRepository(pgPool);
  const notificationStreamKey = `${config.redis.keyPrefix}${config.journey.notificationStreamKey}`;
  const telemetryStreamKey = `${config.redis.keyPrefix}${config.telemetry.streamKey}`;
  const telemetryDlqStreamKey = `${config.redis.keyPrefix}${config.telemetry.dlqStreamKey}`;

  const eventPublisher = new RedisStreamDomainEventPublisher({
    driver: streamDriver,
    streamKey: notificationStreamKey,
    redisClient: redis,
    idempotencyPrefix: `${config.redis.keyPrefix}idemp:jde:`,
  });

  const worker = new JourneyWorkerService({
    streamDriver,
    telemetryStreamKey,
    telemetryDlqStreamKey,
    consumerGroup: config.journey.workerConsumerGroup,
    consumerName: `journey-worker-${process.pid}`,
    repository,
    eventPublisher,
    thresholds: {
      corridorBufferMeters: config.journey.corridorBufferMeters,
      deviationConsecutivePoints: config.journey.deviationConsecutivePoints,
      approachingRadiusMeters: config.journey.approachingRadiusMeters,
      hysteresisExitFactor: config.journey.hysteresisExitFactor,
      stopMinDwellSeconds: config.journey.stopMinDwellSeconds,
      delayThresholdMinutes: config.journey.delayThresholdMinutes,
      gpsLossTimeoutSeconds: config.journey.gpsLossTimeoutSeconds,
    },
    batchSize: config.telemetry.batchSize,
    pelIdleMs: config.telemetry.pelIdleMs,
    maxDeliveryAttempts: config.telemetry.maxDeliveryAttempts,
    logger,
  });

  await worker.start();
  logger.info(
    {
      telemetryStreamKey,
      notificationStreamKey,
      consumerGroup: config.journey.workerConsumerGroup,
    },
    'Journey State Machine worker started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down Journey State Machine worker');
    try {
      await worker.stop();
      await redis.quit();
      await closeDatabasePool(pgPool);
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during Journey State Machine worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isDirectRun) {
  void main();
}
