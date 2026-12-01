import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseError } from '@repo/errors';
import type { AppLogger } from '@repo/logger';
import type { Pool } from 'pg';

const MIGRATION_ADVISORY_LOCK_ID = 84729104;

export interface ParsedSqlMigration {
  readonly upSql: string;
  readonly downSql: string;
}

export interface MigrationRunResult {
  readonly applied: string[];
  readonly skipped: string[];
}

export interface RunMigrationsOptions {
  readonly migrationsDir?: string;
  readonly logger?: AppLogger;
}

export function getDefaultMigrationsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, '../migrations');
}

/**
 * Splits a `node-pg-migrate` formatted `.sql` file into `-- Up Migration` and `-- Down Migration` blocks.
 */
export function parseSqlMigration(content: string): ParsedSqlMigration {
  const upMarker = /^--\s*Up Migration\s*$/im;
  const downMarker = /^--\s*Down Migration\s*$/im;

  const upMatch = upMarker.exec(content);
  const downMatch = downMarker.exec(content);

  if (!upMatch) {
    throw new DatabaseError('Migration file is missing "-- Up Migration" marker');
  }

  const upStart = upMatch.index + upMatch[0].length;
  const upSql = (
    downMatch ? content.slice(upStart, downMatch.index) : content.slice(upStart)
  ).trim();
  const downSql = downMatch ? content.slice(downMatch.index + downMatch[0].length).trim() : '';

  if (!upSql) {
    throw new DatabaseError('Migration file has an empty "-- Up Migration" section');
  }

  return { upSql, downSql };
}

/**
 * Applies pending `.sql` migrations atomically under a PostgreSQL advisory lock,
 * recording applied filenames in `pgmigrations` (compatible with `node-pg-migrate`).
 */
export async function runMigrations(
  pool: Pool,
  options: RunMigrationsOptions = {},
): Promise<MigrationRunResult> {
  const migrationsDir = resolve(options.migrationsDir ?? getDefaultMigrationsDir());
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS pgmigrations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        run_on TIMESTAMP NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ name: string }>('SELECT name FROM pgmigrations');
    const appliedNames = new Set(existing.rows.map((r) => r.name));

    for (const file of files) {
      const migrationName = file.replace(/\.sql$/, '');
      if (appliedNames.has(file) || appliedNames.has(migrationName)) {
        skipped.push(file);
        continue;
      }

      const rawSql = readFileSync(join(migrationsDir, file), 'utf8');
      const { upSql } = parseSqlMigration(rawSql);

      await client.query('BEGIN');
      try {
        await client.query(upSql);
        await client.query('INSERT INTO pgmigrations (name) VALUES ($1)', [migrationName]);
        await client.query('COMMIT');
        applied.push(file);
        options.logger?.info({ migration: file }, 'Applied database migration');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }

    return { applied, skipped };
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID])
      .catch(() => undefined);
    client.release();
  }
}
