import { type AuthSessionService, projectDriverHudDto } from '@repo/auth';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerDriverRoutes(
  app: FastifyInstance,
  deps: { sessionService: AuthSessionService; repository: GatewayRepository },
): void {
  const authenticate = createAuthPreHandler(deps.sessionService);
  const driverOnly = requireRoles(['DRIVER']);

  app.get('/api/v1/driver/hud', { preHandler: [authenticate, driverOnly] }, async (request) => {
    const actor = requireTenantActor(request);
    const rawHud = await deps.repository.getDriverHud(actor);
    if (!rawHud) {
      return { activeTrip: null };
    }
    return { activeTrip: projectDriverHudDto(rawHud) };
  });
}
