# `@repo/db`

PostgreSQL 16 + PostGIS multi-tenant persistence, Row-Level Security (RLS) transaction helpers, SQL migrations, and privacy/retention jobs.

## Migration Tool Choice: `node-pg-migrate` (SQL Mode)

We selected **`node-pg-migrate` with plain SQL migrations** over Prisma or Drizzle migrations because our core requirements rely directly on PostgreSQL engine features:

- Declarative monthly range partitioning (`PARTITION BY RANGE (device_ts)`) on `telemetry_points`
- PostGIS `GEOGRAPHY(Point, 4326)` columns with `GIST` spatial indexes
- `ENABLE` + `FORCE ROW LEVEL SECURITY` policies bound to `safari_app` (`NOBYPASSRLS`)
- Append-only triggers on `audit_logs` and composite `(school_id, id)` tenant-safe foreign keys

Plain SQL migrations avoid ORM abstraction mismatches while keeping versioned `Up`/`Down` scripts in `migrations/` and tracking applied revisions in `pgmigrations` under a PostgreSQL advisory lock.

## RLS & Connection Pooling

Never run tenant queries on a raw `pool.query()`. Always wrap tenant operations with `withTenantContext(pool, { schoolId, role, userId }, async (client) => ...)`:

1. Opens a transaction (`BEGIN`)
2. Switches role via `SET LOCAL ROLE safari_app` (`NOBYPASSRLS`)
3. Sets transaction-local GUCs via `set_config('app.current_school_id' | 'app.current_role' | 'app.current_user_id', ..., true)`
4. Automatically resets role & settings on `COMMIT` or `ROLLBACK` before releasing the pooled client.
