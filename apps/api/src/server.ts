import { loadConfig } from '@repo/config';
import { closeDatabasePool, createDatabasePool } from '@repo/db';
import { createLogger } from '@repo/logger';
import { PostgresNotificationRepository } from '@repo/notifications';
import type { NotificationStreamEvent } from '@repo/types';
import { Redis } from 'ioredis';
import { type ApiServerBundle, createApiServer } from './app.js';
import { RedisRateLimitStore } from './plugins/rate-limit.js';
import {
  PostgresGatewayRepository,
  PostgresTokenSessionStore,
} from './repositories/postgres-repository.js';

async function start(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    service: config.app.serviceName,
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pool = createDatabasePool(config.database, { applicationName: 'safari-api-gateway' });
  const redis = new Redis(config.redis.url, {
    password: config.redis.password,
    maxRetriesPerRequest: 2,
    tls: config.redis.tlsEnabled ? {} : undefined,
  });

  const tokenStore = new PostgresTokenSessionStore(
    pool,
    redis,
    `${config.redis.keyPrefix}jti:revoked:`,
  );
  const rateLimitStore = new RedisRateLimitStore(redis, `${config.redis.keyPrefix}rl:`);
  const repository = new PostgresGatewayRepository(pool, config.security.apiKeyPepper);
  const notificationRepository = new PostgresNotificationRepository(pool);
  const notificationStreamKey = `${config.redis.keyPrefix}${config.journey.notificationStreamKey}`;

  const bundleBox: { current: ApiServerBundle | null } = { current: null };

  const onBoardingNotificationEvent = async (event: NotificationStreamEvent): Promise<void> => {
    if (bundleBox.current) {
      await bundleBox.current.wsHub.broadcastDomainEvent(event);
    }
    await redis.call(
      'XADD',
      notificationStreamKey,
      'MAXLEN',
      '~',
      '100000',
      '*',
      'eventId',
      event.eventId,
      'idempotencyKey',
      event.idempotencyKey,
      'eventType',
      event.eventType,
      'schoolId',
      event.schoolId,
      'tripId',
      event.tripId,
      'occurredAt',
      event.occurredAt,
      'payload',
      JSON.stringify(event),
    );
  };

  const bundle = createApiServer({
    config,
    logger,
    repository,
    tokenStore,
    rateLimitStore,
    notificationRepository,
    onBoardingNotificationEvent,
  });
  bundleBox.current = bundle;

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down Fastify API Gateway');
    await bundle.app.close().catch(() => undefined);
    redis.disconnect();
    await closeDatabasePool(pool).catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    const address = await bundle.app.listen({ host: config.app.host, port: config.app.port });
    logger.info({ address, env: config.app.env }, 'Safari API Gateway listening');
  } catch (error) {
    logger.fatal({ err: error }, 'Failed to start Safari API Gateway');
    redis.disconnect();
    await closeDatabasePool(pool).catch(() => undefined);
    process.exit(1);
  }
}

void start();
