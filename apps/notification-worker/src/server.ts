import { loadConfig } from '@repo/config';
import { closeDatabasePool, createDatabasePool } from '@repo/db';
import { createLogger } from '@repo/logger';
import {
  ConfigurableSmsFallbackAdapter,
  FcmApnsPushAdapter,
  NotificationDispatcher,
  PostgresNotificationRepository,
  RedisAlertDedupAndRateLimiter,
} from '@repo/notifications';
import { IoredisStreamDriver } from '@repo/telemetry-pipeline';
import { Redis } from 'ioredis';
import { NotificationWorkerService } from './worker-service.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    service: `${config.app.serviceName}-notification-worker`,
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pgPool = createDatabasePool(config.database, {
    applicationName: 'safari-notification-worker',
  });

  const redis = new Redis(config.redis.url, {
    password: config.redis.password,
    tls: config.redis.tlsEnabled ? {} : undefined,
    maxRetriesPerRequest: 3,
  });

  const streamDriver = new IoredisStreamDriver(redis);
  const repository = new PostgresNotificationRepository(pgPool);
  const gate = new RedisAlertDedupAndRateLimiter(redis, `${config.redis.keyPrefix}notif:`);

  const pushAdapter = new FcmApnsPushAdapter({
    projectId: config.push.projectId,
    apiKey: config.push.apiKey,
    privateKey: config.push.privateKey,
  });

  const smsAdapter = new ConfigurableSmsFallbackAdapter({
    provider: config.sms.provider,
    senderId: config.sms.senderId,
  });

  const dispatcher = new NotificationDispatcher({
    repository,
    pushAdapter,
    smsAdapter,
    gate,
    config: {
      pushAckTimeoutMs: config.notifications.pushAckTimeoutMs,
      dedupTtlSeconds: config.notifications.dedupTtlSeconds,
      rateLimitMaxPerWindow: config.notifications.rateLimitMaxPerWindow,
      rateLimitWindowSeconds: config.notifications.rateLimitWindowSeconds,
      smsSenderId: config.sms.senderId,
    },
    logger,
  });

  const notificationStreamKey = `${config.redis.keyPrefix}${config.journey.notificationStreamKey}`;
  const dlqStreamKey = `${config.redis.keyPrefix}${config.notifications.dlqStreamKey}`;

  const worker = new NotificationWorkerService({
    streamDriver,
    notificationStreamKey,
    dlqStreamKey,
    consumerGroup: config.notifications.consumerGroup,
    consumerName: `notification-worker-${process.pid}`,
    dispatcher,
    batchSize: config.telemetry.batchSize,
    pelIdleMs: config.telemetry.pelIdleMs,
    maxDeliveryAttempts: config.telemetry.maxDeliveryAttempts,
    logger,
  });

  await worker.start();
  logger.info(
    {
      notificationStreamKey,
      dlqStreamKey,
      consumerGroup: config.notifications.consumerGroup,
    },
    'Notification Dispatcher worker started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down Notification Dispatcher worker');
    try {
      await worker.stop();
      await redis.quit();
      await closeDatabasePool(pgPool);
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during Notification Dispatcher worker shutdown');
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
