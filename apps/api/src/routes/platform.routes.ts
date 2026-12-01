import type { AuthSessionService } from '@repo/auth';
import { UnauthorizedError } from '@repo/errors';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerPlatformRoutes(
  app: FastifyInstance,
  deps: {
    sessionService: AuthSessionService;
    repository: GatewayRepository;
    serviceName: string;
    serviceVersion: string;
  },
): void {
  const authenticate = createAuthPreHandler(deps.sessionService);
  const platformAdminOnly = requireRoles(['PLATFORM_ADMIN']);

  app.get('/healthz', async () => ({
    status: 'ok',
    service: deps.serviceName,
    version: deps.serviceVersion,
    checkedAt: new Date().toISOString(),
  }));

  app.get(
    '/api/v1/platform/metrics',
    { preHandler: [authenticate, platformAdminOnly] },
    async (request) => {
      const actor = request.actor;
      if (!actor) {
        throw new UnauthorizedError();
      }
      return deps.repository.getPlatformHealthMetrics(actor);
    },
  );
}
