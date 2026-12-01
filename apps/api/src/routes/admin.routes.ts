import type { AuthSessionService } from '@repo/auth';
import { UpdateGuardianConsentRequestSchema } from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { sessionService: AuthSessionService; repository: GatewayRepository },
): void {
  const authenticate = createAuthPreHandler(deps.sessionService);
  const schoolAdminOnly = requireRoles(['SCHOOL_ADMIN']);
  const schoolAdminMinorPiiOnly = requireRoles(['SCHOOL_ADMIN'], { minorPiiProtected: true });

  app.get(
    '/api/v1/admin/fleet',
    { preHandler: [authenticate, schoolAdminOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      return deps.repository.getSchoolAdminFleet(actor);
    },
  );

  app.get(
    '/api/v1/admin/roster',
    { preHandler: [authenticate, schoolAdminMinorPiiOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      return deps.repository.getSchoolAdminRoster(actor);
    },
  );

  app.get(
    '/api/v1/admin/audit-logs',
    { preHandler: [authenticate, schoolAdminOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const query = request.query as { limit?: string };
      const parsedLimit = query.limit !== undefined ? Number(query.limit) : 50;
      const limit = Number.isInteger(parsedLimit) ? parsedLimit : 50;
      return deps.repository.getSchoolAdminAuditLogs(actor, limit);
    },
  );

  app.post(
    '/api/v1/admin/consents',
    { preHandler: [authenticate, schoolAdminMinorPiiOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const body = UpdateGuardianConsentRequestSchema.parse(request.body);
      return deps.repository.updateGuardianConsent(actor, body);
    },
  );
}
