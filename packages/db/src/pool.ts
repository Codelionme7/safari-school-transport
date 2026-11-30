import type { AppConfig } from '@repo/config';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
}

export interface CreatePoolOptions {
  applicationName?: string;
}

export function createDatabasePool(
  dbConfig: AppConfig['database'],
  options: CreatePoolOptions = {},
): Pool {
  return new Pool({
    connectionString: dbConfig.url,
    min: dbConfig.poolMin,
    max: dbConfig.poolMax,
    statement_timeout: dbConfig.statementTimeoutMs,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    application_name: options.applicationName ?? 'safari-school-transport',
    ssl: dbConfig.ssl ? { rejectUnauthorized: false } : false,
  });
}

export async function closeDatabasePool(pool: Pool): Promise<void> {
  await pool.end();
}

export type { Pool, PoolClient, QueryResult, QueryResultRow };
