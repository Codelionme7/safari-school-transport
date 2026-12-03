import { randomUUID } from 'node:crypto';
import { type AuthSessionService, projectAttendantRosterDto } from '@repo/auth';
import { mapBoardingActionToDomainEventType } from '@repo/notifications';
import {
  type NotificationStreamEvent,
  OfflineBoardingBatchRequestSchema,
  OfflineBoardingConfirmationSchema,
  RecordBoardingRequestSchema,
  UuidSchema,
} from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler, requireRoles, requireTenantActor } from '../middleware/rbac.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function registerAttendantRoutes(
  app: FastifyInstance,
  deps: {
    sessionService: AuthSessionService;
    repository: GatewayRepository;
    onBoardingNotificationEvent?: (event: NotificationStreamEvent) => Promise<void>;
  },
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

  // Step 6: Single offline-resilient boarding/drop-off confirmation endpoint
  app.post(
    '/api/v1/attendant/boarding-confirmations',
    { preHandler: [authenticate, attendantOnly] },
    async (request, reply) => {
      const actor = requireTenantActor(request);
      const input = OfflineBoardingConfirmationSchema.parse(request.body);

      const receipt = await deps.repository.confirmOfflineBoardingEvent(actor, input);
      if (
        !receipt.deduplicated &&
        receipt.applied_to_current_state &&
        deps.onBoardingNotificationEvent
      ) {
        await deps.onBoardingNotificationEvent({
          eventId: randomUUID(),
          idempotencyKey: `boarding:${receipt.idempotency_key}`,
          eventType: mapBoardingActionToDomainEventType(receipt.event_type),
          schoolId: actor.school_id,
          tripId: receipt.trip_id,
          studentId: receipt.student_id,
          ...(input.stop_id ? { stopId: input.stop_id } : {}),
          boardingStatus: receipt.effective_student_status,
          occurredAt: receipt.device_ts,
          metadata: {
            boardingEventId: receipt.boarding_event_id,
            clockSkewClamped: receipt.clock_skew_clamped,
          },
        });
      }

      return reply.status(receipt.deduplicated ? 200 : 201).send(receipt);
    },
  );

  // Step 6: Offline-first batch queue sync endpoint for delayed/out-of-order attendant scans
  app.post(
    '/api/v1/attendant/boarding-sync',
    { preHandler: [authenticate, attendantOnly] },
    async (request, reply) => {
      const actor = requireTenantActor(request);
      const batch = OfflineBoardingBatchRequestSchema.parse(request.body);
      const summary = await deps.repository.syncOfflineBoardingBatch(actor, batch.events);

      if (deps.onBoardingNotificationEvent) {
        // Compute final winning receipt per student so out-of-order batch syncs emit only current truth
        const latestAppliedByStudent = new Map<string, (typeof summary.results)[number]>();
        for (const item of summary.results) {
          if (!item.deduplicated && item.applied_to_current_state) {
            const prev = latestAppliedByStudent.get(item.student_id);
            if (!prev || Date.parse(item.device_ts) >= Date.parse(prev.device_ts)) {
              latestAppliedByStudent.set(item.student_id, item);
            }
          }
        }

        for (const winning of latestAppliedByStudent.values()) {
          await deps.onBoardingNotificationEvent({
            eventId: randomUUID(),
            idempotencyKey: `boarding:${winning.idempotency_key}`,
            eventType: mapBoardingActionToDomainEventType(winning.event_type),
            schoolId: actor.school_id,
            tripId: winning.trip_id,
            studentId: winning.student_id,
            boardingStatus: winning.effective_student_status,
            occurredAt: winning.device_ts,
            metadata: {
              boardingEventId: winning.boarding_event_id,
              clockSkewClamped: winning.clock_skew_clamped,
            },
          });
        }
      }

      return reply.status(200).send(summary);
    },
  );
}
