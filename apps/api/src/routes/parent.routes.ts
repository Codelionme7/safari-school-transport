import { type AuthSessionService, projectParentActiveTripsDto } from '@repo/auth';
import { ForbiddenError, NotFoundError } from '@repo/errors';
import type { NotificationDispatcher, NotificationRepository } from '@repo/notifications';
import { GuardianNotificationPreferencesSchema, UuidSchema } from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerParentRoutes(
  app: FastifyInstance,
  deps: {
    sessionService: AuthSessionService;
    repository: GatewayRepository;
    notificationRepository?: NotificationRepository;
    notificationDispatcher?: NotificationDispatcher;
  },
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

  // Step 6: Update guardian quiet hours, FCM/APNs push tokens & SMS fallback preferences
  app.put(
    '/api/v1/parent/notification-preferences',
    { preHandler: [authenticate, parentOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const prefs = GuardianNotificationPreferencesSchema.parse(request.body);

      if (deps.notificationRepository) {
        await deps.notificationRepository.upsertGuardianPreferences({
          schoolId: actor.school_id,
          guardianUserId: actor.sub,
          preferences: prefs,
        });
      }

      await deps.repository.recordSecurityAudit({
        schoolId: actor.school_id,
        actorUserId: actor.sub,
        actorRole: 'PARENT',
        action: 'PARENT_NOTIFICATION_PREFS_UPDATED',
        resourceType: 'guardian_notification_preferences',
        resourceId: actor.sub,
        metadata: {
          pushEnabled: prefs.pushEnabled,
          smsFallbackEnabled: prefs.smsFallbackEnabled,
          quietHoursEnabled: prefs.quietHoursEnabled,
        },
      });

      return { updated: true, preferences: prefs };
    },
  );

  // Step 6: Acknowledge push notification receipt (cancels pending SMS fallback timeout)
  app.post(
    '/api/v1/parent/notifications/:deliveryId/ack',
    { preHandler: [authenticate, parentOnly] },
    async (request) => {
      const actor = requireTenantActor(request);
      const { deliveryId } = request.params as { deliveryId: string };
      const validDeliveryId = UuidSchema.parse(deliveryId);

      const acknowledged = deps.notificationDispatcher
        ? await deps.notificationDispatcher.acknowledgePushDelivery({
            schoolId: actor.school_id,
            guardianUserId: actor.sub,
            deliveryId: validDeliveryId,
          })
        : deps.notificationRepository
          ? await deps.notificationRepository.acknowledgePushDelivery({
              schoolId: actor.school_id,
              guardianUserId: actor.sub,
              deliveryId: validDeliveryId,
              ackedAtIso: new Date().toISOString(),
            })
          : false;

      if (!acknowledged) {
        throw new NotFoundError('NotificationDelivery', validDeliveryId, {
          tenantId: actor.school_id,
        });
      }

      await deps.repository.recordSecurityAudit({
        schoolId: actor.school_id,
        actorUserId: actor.sub,
        actorRole: 'PARENT',
        action: 'PARENT_PUSH_NOTIFICATION_ACKED',
        resourceType: 'notification_delivery',
        resourceId: validDeliveryId,
      });

      return { deliveryId: validDeliveryId, acknowledged: true };
    },
  );
}
