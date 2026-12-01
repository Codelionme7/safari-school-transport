import { loadConfig } from '@repo/config';
import { closeDatabasePool, createDatabasePool } from '@repo/db';
import { createLogger } from '@repo/logger';
import { Redis } from 'ioredis';
import { createApiServer } from './app.js';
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

  const { app } = createApiServer({
    config,
    logger,
    repository,
    tokenStore,
    rateLimitStore,
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down Fastify API Gateway');
    await app.close().catch(() => undefined);
    redis.disconnect();
    await closeDatabasePool(pool).catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    const address = await app.listen({ host: config.app.host, port: config.app.port });
    logger.info({ address, env: config.app.env }, 'Safari API Gateway listening');
  } catch (error) {
    logger.fatal({ err: error }, 'Failed to start Safari API Gateway');
    redis.disconnect();
    await closeDatabasePool(pool).catch(() => undefined);
    process.exit(1);
  }
}

void start();
