import type { AuthSessionService } from '@repo/auth';
import { UnauthorizedError } from '@repo/errors';
import { OAuthRevokeRequestSchema, OAuthTokenRequestSchema } from '@repo/types';
import type { FastifyInstance } from 'fastify';
import { createAuthPreHandler } from '../middleware/rbac.js';
import { type RateLimitStore, createRateLimitPreHandler } from '../plugins/rate-limit.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export interface AuthRoutesDeps {
  readonly sessionService: AuthSessionService;
  readonly repository: GatewayRepository;
  readonly rateLimitStore: RateLimitStore;
  readonly authRateLimitMaxPerMinute: number;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const authRateLimiter = createRateLimitPreHandler(deps.rateLimitStore, {
    scope: 'oauth-token',
    maxPerMinute: deps.authRateLimitMaxPerMinute,
  });
  const authenticate = createAuthPreHandler(deps.sessionService);

  app.post('/oauth/token', { preHandler: [authRateLimiter] }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('pragma', 'no-cache');

    const body = OAuthTokenRequestSchema.parse(request.body);

    if (body.grant_type === 'password') {
      const principal = await deps.repository.authenticateWithPassword({
        email: body.email,
        password: body.password,
        schoolSlug: body.school_slug,
      });
      const issued = await deps.sessionService.issueSession(principal);
      return reply.status(200).send(issued.response);
    }

    const rotated = await deps.sessionService.rotateRefreshToken(
      body.refresh_token,
      (userId, schoolId) => deps.repository.resolvePrincipalScopes(userId, schoolId),
    );
    await deps.repository.recordSecurityAudit({
      schoolId: rotated.claims.school_id,
      actorUserId: rotated.claims.sub,
      actorRole: rotated.claims.role,
      action: 'REFRESH_TOKEN_ROTATED',
      resourceType: 'refresh_token_family',
      resourceId: rotated.familyId,
    });

    return reply.status(200).send(rotated.response);
  });

  app.post('/oauth/revoke', { preHandler: [authenticate] }, async (request, reply) => {
    const actor = request.actor;
    if (!actor) {
      throw new UnauthorizedError();
    }

    const body = OAuthRevokeRequestSchema.parse(request.body ?? {});
    await deps.sessionService.revokeAccessToken(actor);

    let revokedSessions = 0;
    if (body.revoke_all) {
      revokedSessions = await deps.sessionService.revokeAllUserSessions(actor.sub);
    } else if (body.token) {
      const revoked = await deps.sessionService.revokeRefreshToken(body.token);
      revokedSessions = revoked ? 1 : 0;
    }

    await deps.repository.recordSecurityAudit({
      schoolId: actor.school_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      action: 'AUTH_TOKEN_REVOKED',
      resourceType: 'user_session',
      resourceId: actor.sub,
      metadata: { revokedRefreshFamilies: revokedSessions, jti: actor.jti },
    });

    return reply.status(200).send({
      revoked: true,
      revokedRefreshFamilies: revokedSessions,
    });
  });

  app.get('/auth/me', { preHandler: [authenticate] }, async (request) => {
    const actor = request.actor;
    if (!actor) {
      throw new UnauthorizedError();
    }
    return {
      userId: actor.sub,
      role: actor.role,
      schoolId: actor.school_id,
      assignedRouteIds: actor.assigned_route_ids,
      assignedBusIds: actor.assigned_bus_ids,
      consentedStudentIds: actor.consented_student_ids,
    };
  });
}
