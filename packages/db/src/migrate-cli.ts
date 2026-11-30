import { loadConfig } from '@repo/config';
import { createLogger } from '@repo/logger';
import { runMigrations } from './migrator.js';
import { closeDatabasePool, createDatabasePool } from './pool.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    service: 'db-migrator',
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pool = createDatabasePool(config.database, { applicationName: 'safari-db-migrator' });
  try {
    const result = await runMigrations(pool, { logger });
    logger.info(
      { applied: result.applied, skippedCount: result.skipped.length },
      'Database migrations completed',
    );
  } catch (error) {
    logger.fatal({ err: error }, 'Database migration failed');
    process.exitCode = 1;
  } finally {
    await closeDatabasePool(pool);
  }
}

void main();
