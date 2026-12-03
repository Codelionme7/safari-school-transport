import { AuthSessionService, JwtTokenService, type TokenSessionStore } from '@repo/auth';
import type { AppConfig } from '@repo/config';
import type { AppLogger } from '@repo/logger';
import {
  type NotificationDispatcher,
  type NotificationRepository,
  ScopedLiveTripWebSocketHub,
} from '@repo/notifications';
import type { NotificationStreamEvent } from '@repo/types';
import { fastify, type FastifyInstance } from 'fastify';
import { registerCors } from './plugins/cors.js';
import { registerErrorHandlers } from './plugins/error-handler.js';
import {
  InMemoryRateLimitStore,
  type RateLimitStore,
  registerGlobalRateLimit,
} from './plugins/rate-limit.js';
import { registerRequestContext, resolveRequestId } from './plugins/request-context.js';
import { registerSecurityHeaders } from './plugins/security-headers.js';
import type { GatewayRepository } from './repositories/gateway-repository.js';
import { registerAdminRoutes } from './routes/admin.routes.js';
import { registerAttendantRoutes } from './routes/attendant.routes.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerDriverRoutes } from './routes/driver.routes.js';
import { registerParentRoutes } from './routes/parent.routes.js';
import { registerPlatformRoutes } from './routes/platform.routes.js';

export interface CreateApiServerDependencies {
  readonly config: Pick<AppConfig, 'app' | 'security' | 'api'>;
  readonly logger: AppLogger;
  readonly repository: GatewayRepository;
  readonly tokenStore: TokenSessionStore;
  readonly rateLimitStore?: RateLimitStore;
  readonly notificationRepository?: NotificationRepository;
  readonly notificationDispatcher?: NotificationDispatcher;
  readonly onBoardingNotificationEvent?: (event: NotificationStreamEvent) => Promise<void>;
}

export interface ApiServerBundle {
  readonly app: FastifyInstance;
  readonly sessionService: AuthSessionService;
  readonly jwtService: JwtTokenService;
  readonly wsHub: ScopedLiveTripWebSocketHub;
}

/**
 * Builds a configured Fastify v5 API Gateway with OAuth2/JWT auth, RBAC,
 * privacy-scoped DTO projections, authenticated WebSockets, rate limiting,
 * security headers, CORS, and standardized errors.
 */
export function createApiServer(deps: CreateApiServerDependencies): ApiServerBundle {
  const app = fastify({
    logger: false,
    disableRequestLogging: true,
    trustProxy: true,
    bodyLimit: 256 * 1024,
    genReqId: (req) =>
      resolveRequestId({
        headers: req.headers as Record<string, string | string[] | undefined>,
      }),
  });

  app.decorateRequest('actor', undefined);

  const jwtService = new JwtTokenService({
    secret: deps.config.security.jwtSecret,
    accessTtlSeconds: deps.config.api.jwtAccessTtlSeconds,
  });

  const sessionService = new AuthSessionService({
    jwtService,
    store: deps.tokenStore,
    refreshTtlDays: deps.config.api.jwtRefreshTtlDays,
    onReuseDetected: (record) => deps.repository.handleRefreshReuseDetected(record),
  });

  const wsHub = new ScopedLiveTripWebSocketHub({
    sessionService,
    accessResolver: deps.notificationRepository ?? deps.repository,
    logger: deps.logger,
    onPushAck: async ({ schoolId, guardianUserId, deliveryId }) => {
      if (deps.notificationDispatcher) {
        return deps.notificationDispatcher.acknowledgePushDelivery({
          schoolId,
          guardianUserId,
          deliveryId,
        });
      }
      if (deps.notificationRepository) {
        return deps.notificationRepository.acknowledgePushDelivery({
          schoolId,
          guardianUserId,
          deliveryId,
          ackedAtIso: new Date().toISOString(),
        });
      }
      return false;
    },
  });

  wsHub.attachToServer(app.server, '/ws/v1/trips/live');
  app.addHook('onClose', async () => {
    wsHub.closeAll();
  });

  const handleBoardingNotification = async (event: NotificationStreamEvent): Promise<void> => {
    if (deps.onBoardingNotificationEvent) {
      await deps.onBoardingNotificationEvent(event);
      return;
    }
    if (deps.notificationDispatcher) {
      await deps.notificationDispatcher.dispatchEvent(event);
      return;
    }
    await wsHub.broadcastDomainEvent(event);
  };

  const rateLimitStore = deps.rateLimitStore ?? new InMemoryRateLimitStore();

  registerRequestContext(app, deps.logger);
  registerSecurityHeaders(app);
  registerCors(app, { allowedOrigins: deps.config.api.corsAllowedOrigins });
  registerGlobalRateLimit(app, rateLimitStore, deps.config.api.rateLimitMaxPerMinute);
  registerErrorHandlers(app, deps.logger);

  registerPlatformRoutes(app, {
    sessionService,
    repository: deps.repository,
    serviceName: deps.config.app.serviceName,
    serviceVersion: deps.config.app.serviceVersion,
  });
  registerAuthRoutes(app, {
    sessionService,
    repository: deps.repository,
    rateLimitStore,
    authRateLimitMaxPerMinute: deps.config.api.authRateLimitMaxPerMinute,
  });
  registerParentRoutes(app, {
    sessionService,
    repository: deps.repository,
    notificationRepository: deps.notificationRepository,
    notificationDispatcher: deps.notificationDispatcher,
  });
  registerDriverRoutes(app, { sessionService, repository: deps.repository });
  registerAttendantRoutes(app, {
    sessionService,
    repository: deps.repository,
    onBoardingNotificationEvent: handleBoardingNotification,
  });
  registerAdminRoutes(app, { sessionService, repository: deps.repository });

  return {
    app,
    sessionService,
    jwtService,
    wsHub,
  };
}
