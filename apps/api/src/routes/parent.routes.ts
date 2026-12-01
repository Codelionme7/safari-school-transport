import { type AuthSessionService, projectParentActiveTripsDto } from '@repo/auth';
import { ForbiddenError } from '@repo/errors';
import { UuidSchema } from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerParentRoutes(
  app: FastifyInstance,
  deps: { sessionService: AuthSessionService; repository: GatewayRepository },
): void {
  const authenticate = createAuthPreHandler(deps.sessionService);
  const parentOnly = requireRoles(['PARENT'], { minorPiiProtected: true });

  app.get(
    '/api/v1/parent/children/trips',
    { preHandler: [authenticate, parentOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const { rows, liveConsentedStudentIds } = await deps.repository.getParentActiveTrips(actor);

      // Intersect token claims with live DB consent state so newly revoked consents take effect immediately!
      const tokenStudentSet = new Set(actor.consented_student_ids);
      const allowedIds = new Set<string>(
        Array.from(liveConsentedStudentIds).filter((id) => tokenStudentSet.has(id)),
      );

      return projectParentActiveTripsDto(rows, allowedIds);
    },
  );

  app.get(
    '/api/v1/parent/children/:studentId/eta',
    { preHandler: [authenticate, parentOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const { studentId } = request.params as { studentId: string };
      const parsedStudentId = UuidSchema.parse(studentId);

      if (!actor.consented_student_ids.includes(parsedStudentId)) {
        throw new ForbiddenError(
          'Guardian does not have active consent for the requested student',
          { correlationId: request.id, tenantId: actor.school_id },
        );
      }

      const { rows, liveConsentedStudentIds } = await deps.repository.getParentActiveTrips(actor);
      if (!liveConsentedStudentIds.has(parsedStudentId)) {
        throw new ForbiddenError('Guardian consent for this student is not currently granted', {
          correlationId: request.id,
          tenantId: actor.school_id,
        });
      }

      const projected = projectParentActiveTripsDto(rows, new Set([parsedStudentId]));
      const match = projected.childrenTrips[0] ?? null;
      return { childTrip: match };
    },
  );
}
