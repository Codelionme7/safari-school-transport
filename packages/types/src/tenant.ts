import { z } from 'zod';
import { SchoolIdSchema, TenantIdSchema, UuidSchema } from './primitives.js';

export const ActorRoleSchema = z.enum([
  'super_admin',
  'tenant_admin',
  'transport_manager',
  'dispatcher',
  'driver',
  'attendant',
  'guardian',
  'system',
]);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

/**
 * Canonical database/RLS role enum for PostgreSQL enforcement.
 */
export const DbUserRoleSchema = z.enum([
  'PARENT',
  'DRIVER',
  'ATTENDANT',
  'SCHOOL_ADMIN',
  'PLATFORM_ADMIN',
]);
export type DbUserRole = z.infer<typeof DbUserRoleSchema>;

/**
 * Guardian consent lifecycle states for student visibility and notifications.
 */
export const ConsentStatusSchema = z.enum(['PENDING', 'GRANTED', 'REVOKED']);
export type ConsentStatus = z.infer<typeof ConsentStatusSchema>;

/**
 * Request/job-scoped multi-tenant execution context.
 */
export const TenantContextSchema = z.object({
  tenantId: TenantIdSchema,
  schoolId: SchoolIdSchema.optional(),
  correlationId: UuidSchema,
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

export const AuthenticatedActorSchema = z.object({
  actorId: UuidSchema,
  tenantId: TenantIdSchema,
  role: ActorRoleSchema,
  schoolIds: z.array(SchoolIdSchema),
});
export type AuthenticatedActor = z.infer<typeof AuthenticatedActorSchema>;
