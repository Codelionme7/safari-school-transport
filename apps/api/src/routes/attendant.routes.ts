import { type AuthSessionService, projectAttendantRosterDto } from '@repo/auth';
import { RecordBoardingRequestSchema, UuidSchema } from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerAttendantRoutes(
  app: FastifyInstance,
  deps: { sessionService: AuthSessionService; repository: GatewayRepository },
): void {
  const authenticate = createAuthPreHandler(deps.sessionService);
  const attendantOnly = requireRoles(['ATTENDANT'], { minorPiiProtected: true });

  app.get(
    '/api/v1/attendant/trips/:tripId/roster',
    { preHandler: [authenticate, attendantOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const { tripId } = request.params as { tripId: string };
      const validTripId = UuidSchema.parse(tripId);
      const source = await deps.repository.getAttendantTripRoster(actor, validTripId);
      return projectAttendantRosterDto(source);
    },
  );

  app.post(
    '/api/v1/attendant/trips/:tripId/boarding-events',
    { preHandler: [authenticate, attendantOnly] },
    async (request, reply) => {
      const actor = requireTenantActor(request);
      const { tripId } = request.params as { tripId: string };
      const validTripId = UuidSchema.parse(tripId);
      const body = RecordBoardingRequestSchema.parse(request.body);

      const recorded = await deps.repository.recordBoardingEvent(actor, validTripId, body);
      return reply.status(recorded.deduplicated ? 200 : 201).send(recorded);
    },
  );
}
