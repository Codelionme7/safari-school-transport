import type { AuthSessionService } from '@repo/auth';
import { ForbiddenError, UnauthorizedError } from '@repo/errors';
import type { AccessTokenClaims, DbUserRole } from '@repo/types';
import type { FastifyReply, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: AccessTokenClaims;
  }
}

export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (!authorizationHeader) {
    throw new UnauthorizedError('Authorization header is required');
  }

  const spaceIdx = authorizationHeader.indexOf(' ');
  if (spaceIdx <= 0) {
    throw new UnauthorizedError('Authorization header must use Bearer scheme');
  }

  const scheme = authorizationHeader.slice(0, spaceIdx);
  const token = authorizationHeader.slice(spaceIdx + 1).trim();
  if (scheme.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Authorization header must use Bearer scheme');
  }

  return token;
}

export function createAuthPreHandler(sessionService: AuthSessionService) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const rawToken = extractBearerToken(request.headers.authorization);
    const claims = await sessionService.verifyActiveAccessToken(rawToken);
    request.actor = claims;
  };
}

export interface RbacGuardOptions {
  /**
   * When true, produces an explicit privacy-policy error message if PLATFORM_ADMIN attempts access.
   */
  readonly minorPiiProtected?: boolean;
}

export function requireRoles(allowedRoles: readonly DbUserRole[], options: RbacGuardOptions = {}) {
  const allowed = new Set<DbUserRole>(allowedRoles);

  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const actor = request.actor;
    if (!actor) {
      throw new UnauthorizedError('Authentication is required', {
        correlationId: request.id,
      });
    }

    if (actor.role === 'PLATFORM_ADMIN' && !allowed.has('PLATFORM_ADMIN')) {
      const reason = options.minorPiiProtected
        ? 'PLATFORM_ADMIN is blocked from raw minor PII endpoints by privacy policy'
        : 'PLATFORM_ADMIN is not permitted on tenant-scoped operational endpoints';
      throw new ForbiddenError(reason, {
        correlationId: request.id,
      });
    }

    if (!allowed.has(actor.role)) {
      throw new ForbiddenError(`Role "${actor.role}" is not authorized to access this resource`, {
        correlationId: request.id,
        tenantId: actor.school_id ?? undefined,
      });
    }

    if (actor.role !== 'PLATFORM_ADMIN' && !actor.school_id) {
      throw new ForbiddenError('Tenant school_id scope is required', {
        correlationId: request.id,
      });
    }
  };
}

export function requireTenantActor(
  request: FastifyRequest,
): AccessTokenClaims & { school_id: string } {
  const actor = request.actor;
  if (!actor) {
    throw new UnauthorizedError('Authentication is required', { correlationId: request.id });
  }
  if (!actor.school_id) {
    throw new ForbiddenError('Tenant school_id scope is required', { correlationId: request.id });
  }
  return actor as AccessTokenClaims & { school_id: string };
}
