import { ForbiddenError } from '@repo/errors';
import type { FastifyInstance } from 'fastify';

export interface CorsOptions {
  readonly allowedOrigins: readonly string[];
}

/**
 * Enforces explicit origin allowlist CORS headers and handles OPTIONS preflight requests.
 */
export function registerCors(app: FastifyInstance, options: CorsOptions): void {
  const allowedSet = new Set(options.allowedOrigins);
  const allowWildcard = allowedSet.has('*');

  app.addHook('onRequest', async (request, reply) => {
    const originHeader = request.headers.origin;
    reply.header('vary', 'Origin');

    if (originHeader) {
      if (!allowWildcard && !allowedSet.has(originHeader)) {
        if (request.method === 'OPTIONS') {
          throw new ForbiddenError('Origin is not allowed by CORS policy');
        }
        return;
      }

      reply.header('access-control-allow-origin', allowWildcard ? '*' : originHeader);
      if (!allowWildcard) {
        reply.header('access-control-allow-credentials', 'true');
      }
      reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header(
        'access-control-allow-headers',
        'Authorization, Content-Type, X-Request-Id, Idempotency-Key',
      );
      reply.header(
        'access-control-expose-headers',
        'x-request-id, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, retry-after',
      );
      reply.header('access-control-max-age', '86400');
    }

    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
  });
}
