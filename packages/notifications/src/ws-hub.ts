import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthSessionService } from '@repo/auth';
import type { AppLogger } from '@repo/logger';
import {
  type AccessTokenClaims,
  AttendantWebSocketFrameSchema,
  DriverWebSocketFrameSchema,
  type EffectiveStudentBoardingStatus,
  JourneyDomainEventTypeSchema,
  type NotificationStreamEvent,
  ParentWebSocketFrameSchema,
  SchoolAdminWebSocketFrameSchema,
  UuidSchema,
} from '@repo/types';
import {
  computeWebSocketAcceptKey,
  decodeWsFrames,
  encodeWsFrame,
  encodeWsTextFrame,
} from './ws-protocol.js';

export interface ParentStudentLiveScope {
  readonly studentId: string;
  readonly studentDisplayName: string;
  readonly boardingStatus: 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION';
  readonly assignedStopName: string | null;
}

export interface LiveTripAccessResolver {
  /**
   * Resolves ONLY currently-consented (`consent_status = 'GRANTED'`) linked students
   * on `tripId` for `guardianUserId` in `schoolId`.
   */
  resolveConsentedParentStudentsForTrip(params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly tripId: string;
  }): Promise<readonly ParentStudentLiveScope[]>;

  /**
   * Checks whether `attendantUserId` is assigned to `tripId` within `schoolId`.
   */
  isAttendantAssignedToTrip(params: {
    readonly schoolId: string;
    readonly attendantUserId: string;
    readonly tripId: string;
  }): Promise<boolean>;
}

interface ConnectedSocketClient {
  readonly connectionId: string;
  readonly socket: Duplex;
  readonly claims: AccessTokenClaims & { school_id: string };
}

function mapJourneyStateToCoarseTripStatus(
  state?: string,
): 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'EMERGENCY_HALTED' {
  if (state === 'SCHEDULED') return 'SCHEDULED';
  if (state === 'COMPLETED') return 'COMPLETED';
  return 'IN_PROGRESS';
}

function mapEffectiveToParentBoardingStatus(
  status?: EffectiveStudentBoardingStatus,
): 'ASSIGNED' | 'BOARDED' | 'ALIGHTED' | 'ABSENT' | 'EXCEPTION' {
  if (!status || status === 'CANCELLED') return 'ASSIGNED';
  return status;
}

function writeUpgradeHttpError(
  socket: Duplex,
  statusCode: number,
  code: string,
  message: string,
): void {
  const body = JSON.stringify({ error: { code, message } });
  const statusText =
    statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Bad Request';
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function extractUpgradeBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }

  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const queryToken = parsed.searchParams.get('token');
      if (queryToken && queryToken.trim().length > 0) {
        return queryToken.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Authenticated WebSocket hub broadcasting role-scoped live trip updates while enforcing
 * identical RBAC, tenant isolation, and "Visibility Without Exposure" privacy rules as REST.
 */
export class ScopedLiveTripWebSocketHub {
  private readonly sessionService: AuthSessionService;
  private readonly accessResolver: LiveTripAccessResolver;
  private readonly logger: AppLogger;
  private readonly onPushAck?: (params: {
    readonly schoolId: string;
    readonly guardianUserId: string;
    readonly deliveryId: string;
  }) => Promise<boolean>;
  private readonly clients = new Map<string, ConnectedSocketClient>();

  constructor(options: {
    readonly sessionService: AuthSessionService;
    readonly accessResolver: LiveTripAccessResolver;
    readonly logger: AppLogger;
    readonly onPushAck?: (params: {
      readonly schoolId: string;
      readonly guardianUserId: string;
      readonly deliveryId: string;
    }) => Promise<boolean>;
  }) {
    this.sessionService = options.sessionService;
    this.accessResolver = options.accessResolver;
    this.logger = options.logger;
    this.onPushAck = options.onPushAck;
  }

  public get activeConnectionCount(): number {
    return this.clients.size;
  }

  public attachToServer(server: HttpServer, path = '/ws/v1/trips/live'): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head, path);
    });
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    expectedPath: string,
  ): Promise<void> {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      writeUpgradeHttpError(socket, 400, 'BAD_REQUEST', 'Malformed WebSocket URL');
      return;
    }

    if (pathname !== expectedPath) {
      writeUpgradeHttpError(socket, 400, 'NOT_FOUND', 'Unknown WebSocket endpoint');
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || wsKey.trim().length === 0) {
      writeUpgradeHttpError(socket, 400, 'BAD_REQUEST', 'Missing Sec-WebSocket-Key header');
      return;
    }

    const rawToken = extractUpgradeBearerToken(req);
    if (!rawToken) {
      writeUpgradeHttpError(socket, 401, 'UNAUTHENTICATED', 'Missing Bearer access token');
      return;
    }

    let claims: AccessTokenClaims;
    try {
      claims = await this.sessionService.verifyActiveAccessToken(rawToken);
    } catch {
      writeUpgradeHttpError(socket, 401, 'UNAUTHENTICATED', 'Invalid or revoked access token');
      return;
    }

    if (claims.role === 'PLATFORM_ADMIN' || claims.school_id === null) {
      writeUpgradeHttpError(
        socket,
        403,
        'FORBIDDEN',
        'PLATFORM_ADMIN accounts are blocked from raw minor PII live trip streams',
      );
      return;
    }

    const tenantClaims = claims as AccessTokenClaims & { school_id: string };
    const acceptKey = computeWebSocketAcceptKey(wsKey);

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
    );

    const connectionId = randomUUID();
    const client: ConnectedSocketClient = {
      connectionId,
      socket,
      claims: tenantClaims,
    };
    this.clients.set(connectionId, client);

    const carryBox: { buf: Buffer } = {
      buf: head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
    };

    const cleanup = (): void => {
      this.clients.delete(connectionId);
    };

    socket.once('close', cleanup);
    socket.once('end', cleanup);
    socket.once('error', cleanup);

    const handleChunk = (chunk: Buffer): void => {
      try {
        carryBox.buf = carryBox.buf.length > 0 ? Buffer.concat([carryBox.buf, chunk]) : chunk;
        const decoded = decodeWsFrames(carryBox.buf);
        carryBox.buf = decoded.remaining;

        for (const frame of decoded.frames) {
          if (frame.opcode === 0x08) {
            cleanup();
            socket.write(encodeWsFrame(0x08, Buffer.alloc(0), false));
            socket.end();
            return;
          }
          if (frame.opcode === 0x09) {
            socket.write(encodeWsFrame(0x0a, frame.payload, false));
          } else if (frame.opcode === 0x01) {
            void this.handleClientTextMessage(client, frame.payload.toString('utf8'));
          }
        }
      } catch (err) {
        this.logger.warn({ err, connectionId }, 'Closing WebSocket due to malformed client frame');
        cleanup();
        socket.destroy();
      }
    };

    if (carryBox.buf.length > 0) {
      const initial = carryBox.buf;
      carryBox.buf = Buffer.alloc(0);
      handleChunk(initial);
    }

    socket.on('data', (chunk: Buffer) => handleChunk(chunk));
  }

  private async handleClientTextMessage(
    client: ConnectedSocketClient,
    rawText: string,
  ): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed['type'] === 'PUSH_ACK' && client.claims.role === 'PARENT' && this.onPushAck) {
      const deliveryCheck = UuidSchema.safeParse(parsed['deliveryId']);
      if (!deliveryCheck.success) {
        return;
      }
      const acked = await this.onPushAck({
        schoolId: client.claims.school_id,
        guardianUserId: client.claims.sub,
        deliveryId: deliveryCheck.data,
      });
      if (!client.socket.destroyed) {
        client.socket.write(
          encodeWsTextFrame(
            JSON.stringify({
              type: 'PUSH_ACK_CONFIRMED',
              deliveryId: deliveryCheck.data,
              acknowledged: acked,
            }),
          ),
        );
      }
    }
  }

  /**
   * Broadcasts `event` to all authorized sockets in `event.schoolId`, projecting each
   * recipient's payload strictly according to their role & live consent boundaries.
   */
  public async broadcastDomainEvent(event: NotificationStreamEvent): Promise<number> {
    let deliveredFrames = 0;

    for (const client of this.clients.values()) {
      if (client.socket.destroyed || client.claims.school_id !== event.schoolId) {
        continue;
      }

      const role = client.claims.role;

      if (role === 'PARENT') {
        const consentedStudents = await this.accessResolver.resolveConsentedParentStudentsForTrip({
          schoolId: event.schoolId,
          guardianUserId: client.claims.sub,
          tripId: event.tripId,
        });

        for (const student of consentedStudents) {
          if (event.studentId && event.studentId !== student.studentId) {
            continue;
          }

          const frame = ParentWebSocketFrameSchema.parse({
            type: 'PARENT_TRIP_UPDATE',
            eventType: event.eventType,
            tripId: event.tripId,
            studentId: student.studentId,
            studentDisplayName: student.studentDisplayName,
            tripStatus: mapJourneyStateToCoarseTripStatus(event.currentState),
            boardingStatus:
              event.studentId === student.studentId && event.boardingStatus
                ? mapEffectiveToParentBoardingStatus(event.boardingStatus)
                : student.boardingStatus,
            stopName: event.stopName ?? student.assignedStopName,
            relativeEtaMinutes: event.etaMinutes ?? null,
            occurredAt: event.occurredAt,
          });

          client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
          deliveredFrames += 1;
        }
      } else if (role === 'DRIVER') {
        // DRIVER receives vehicle/route journey events ONLY — never student boarding PII
        const journeyType = JourneyDomainEventTypeSchema.safeParse(event.eventType);
        if (!journeyType.success || !event.busId || !event.routeId || !event.currentState) {
          continue;
        }
        const assignedToBusOrRoute =
          client.claims.assigned_bus_ids.includes(event.busId) ||
          client.claims.assigned_route_ids.includes(event.routeId);
        if (!assignedToBusOrRoute) {
          continue;
        }

        const frame = DriverWebSocketFrameSchema.parse({
          type: 'DRIVER_TRIP_UPDATE',
          eventType: journeyType.data,
          tripId: event.tripId,
          busId: event.busId,
          routeId: event.routeId,
          currentState: event.currentState,
          stopId: event.stopId ?? null,
          stopName: event.stopName ?? null,
          etaMinutes: event.etaMinutes ?? null,
          delayMinutes: event.delayMinutes ?? null,
          occurredAt: event.occurredAt,
        });

        client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
        deliveredFrames += 1;
      } else if (role === 'ATTENDANT') {
        const isAssigned = await this.accessResolver.isAttendantAssignedToTrip({
          schoolId: event.schoolId,
          attendantUserId: client.claims.sub,
          tripId: event.tripId,
        });
        if (!isAssigned) {
          continue;
        }

        const frame = AttendantWebSocketFrameSchema.parse({
          type: 'ATTENDANT_ROSTER_UPDATE',
          eventType: event.eventType,
          tripId: event.tripId,
          routeId: event.routeId ?? null,
          currentState: event.currentState ?? null,
          studentId: event.studentId ?? null,
          studentDisplayName: event.studentDisplayName ?? null,
          boardingStatus: event.boardingStatus ?? null,
          stopId: event.stopId ?? null,
          stopName: event.stopName ?? null,
          occurredAt: event.occurredAt,
        });

        client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
        deliveredFrames += 1;
      } else if (role === 'SCHOOL_ADMIN') {
        const frame = SchoolAdminWebSocketFrameSchema.parse({
          type: 'ADMIN_FLEET_UPDATE',
          eventType: event.eventType,
          schoolId: event.schoolId,
          tripId: event.tripId,
          routeId: event.routeId ?? null,
          busId: event.busId ?? null,
          currentState: event.currentState ?? null,
          studentId: event.studentId ?? null,
          boardingStatus: event.boardingStatus ?? null,
          stopId: event.stopId ?? null,
          stopName: event.stopName ?? null,
          etaMinutes: event.etaMinutes ?? null,
          delayMinutes: event.delayMinutes ?? null,
          corridorDistanceMeters: event.corridorDistanceMeters ?? null,
          occurredAt: event.occurredAt,
        });

        client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
        deliveredFrames += 1;
      }
    }

    return deliveredFrames;
  }

  public closeAll(): void {
    for (const client of this.clients.values()) {
      if (!client.socket.destroyed) {
        client.socket.destroy();
      }
    }
    this.clients.clear();
  }
}
