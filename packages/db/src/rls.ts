import { randomUUID } from 'node:crypto';
import { DatabaseError, ForbiddenError, ValidationError } from '@repo/errors';
import { type DbUserRole, DbUserRoleSchema, UuidSchema } from '@repo/types';
import type { Pool, PoolClient } from 'pg';
import type { Queryable } from './pool.js';

export const DB_APP_ROLE = 'safari_app';

export type TenantDbRole = Exclude<DbUserRole, 'PLATFORM_ADMIN'>;

export interface TenantDbContext {
  readonly schoolId: string;
  readonly role: TenantDbRole;
  readonly userId?: string;
}

export interface PlatformAdminDbContext {
  readonly userId?: string;
}

export interface AuditLogInput {
  readonly schoolId: string | null;
  readonly actorUserId: string | null;
  readonly actorRole: DbUserRole;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly metadata?: Record<string, unknown>;
}

function getPgErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function isRlsViolationError(error: unknown): boolean {
  return getPgErrorCode(error) === '42501';
}

export function isUniqueViolationError(error: unknown): boolean {
  return getPgErrorCode(error) === '23505';
}

/**
 * Executes a callback inside a PostgreSQL transaction scoped to a single school tenant.
 * Uses `SET LOCAL ROLE safari_app` and transaction-local GUCs (`set_config(..., true)`)
 * so pooled connections never leak tenant context across requests.
 */
export async function withTenantContext<T>(
  pool: Pool,
  context: TenantDbContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const schoolResult = UuidSchema.safeParse(context.schoolId);
  if (!schoolResult.success) {
    throw ValidationError.fromZodError(schoolResult.error, {
      message: 'Invalid schoolId for tenant database context',
    });
  }

  const roleResult = DbUserRoleSchema.safeParse(context.role);
  if (!roleResult.success) {
    throw ValidationError.fromZodError(roleResult.error, {
      message: 'Invalid role for tenant database context',
    });
  }

  if (roleResult.data === 'PLATFORM_ADMIN') {
    throw new ForbiddenError(
      'PLATFORM_ADMIN cannot be used with withTenantContext; use withPlatformAdminContext explicitly',
    );
  }

  let validatedUserId = '';
  if (context.userId !== undefined) {
    const userResult = UuidSchema.safeParse(context.userId);
    if (!userResult.success) {
      throw ValidationError.fromZodError(userResult.error, {
        message: 'Invalid userId for tenant database context',
      });
    }
    validatedUserId = userResult.data;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${DB_APP_ROLE}`);
    await client.query(
      `SELECT
         set_config('app.current_school_id', $1, true),
         set_config('app.current_role', $2, true),
         set_config('app.current_user_id', $3, true)`,
      [schoolResult.data, roleResult.data, validatedUserId],
    );

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Executes a callback inside a PostgreSQL transaction with PLATFORM_ADMIN RLS context.
 * Intended strictly for cross-tenant platform administration and retention jobs.
 */
export async function withPlatformAdminContext<T>(
  pool: Pool,
  context: PlatformAdminDbContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  let validatedUserId = '';
  if (context.userId !== undefined) {
    const userResult = UuidSchema.safeParse(context.userId);
    if (!userResult.success) {
      throw ValidationError.fromZodError(userResult.error, {
        message: 'Invalid userId for platform admin database context',
      });
    }
    validatedUserId = userResult.data;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${DB_APP_ROLE}`);
    await client.query(
      `SELECT
         set_config('app.current_school_id', '', true),
         set_config('app.current_role', 'PLATFORM_ADMIN', true),
         set_config('app.curent_user_id', $1, true)`,
      [validatedUserId],
    );

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Appends an immutable record to `audit_logs`.
 * Generates the UUID client-side instead of `RETURNING id`,so non-admin roles
 * (PARENT, DRIVER, ATTENDANT) can append audit records without requiring SELECT RLS access on `audit_logs`.
 */
export async function appendAuditLog(client: Queryable, entry: AuditLogInput): Promise<string> {
  if (entry.actorRole !== 'PLATFORM_ADMIN' && entry.schoolId === null) {
    throw new ValidationError('schoolId is required on audit logs for non-platform actors');
  }

  const generatedId = randomUUID();
  const result = await client.query<{ id?: string }>(
    `INSERT INTO audit_logs (
       id,
       school_id,
       actor_user_id,
       actor_role,
       action,
       resource_type,
       resource_id,
       metadata
     )
     VALUES ($1, $2, $3, $4::user_role, $5, $6, $7, $8::jsonb)`,
    [
      generatedId,
      entry.schoolId,
      entry.actorUserId,
      entry.actorRole,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      JSON.stringify(entry.metadata ?? {}),
    ],
  );

  if ((result.rowCount ?? 1) < 1 && !result.rows[0]?.id) {
    throw new DatabaseError('Failed to persist audit log entry');
  }
  return result.rows[0]?.id ?? generatedId;
}
