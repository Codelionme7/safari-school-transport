import { randomUUID } from 'node:crypto';
import type { AppLogger } from '@repo/logger';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{8,64}$/;

export function resolveRequestId(req: {
  headers: Record<string, string | string[] | undefined>;
}): string {
  const incoming = req.headers['x-request-id'];
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  if (candidate && SAFE_REQUEST_ID_REGEX.test(candidate)) {
    return candidate;
  }
  return randomUUID();
}

export function registerRequestContext(app: FastifyInstance, logger: AppLogger): void {
  app.addHook('onRequest', async (request: FastifyRequest, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.addHook('onResponse', async (request, reply) => {
    logger.info(
      {
        requestId: request.id,
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        actorId: request.actor?.sub,
        tenantId: request.actor?.school_id ?? undefined,
        role: request.actor?.role,
      },
      'HTTP request completed',
    );
  });
}
