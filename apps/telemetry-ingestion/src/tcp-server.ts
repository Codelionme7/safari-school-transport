import { createServer as createNetServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer, type TlsOptions } from 'node:tls';
import type { AppLogger } from '@repo/logger';
import type { TelemetryIngestorCore } from './ingestor-core.js';

export interface TcpTelemetryServerOptions {
  readonly host: string;
  readonly port: number;
  readonly core: TelemetryIngestorCore;
  readonly logger: AppLogger;
  readonly tlsOptions?: TlsOptions;
  readonly maxLineBytes?: number;
  readonly socketIdleTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly sendAck?: boolean;
}

/**
 * Persistent NDJSON TCP/TLS ingestion server for hardwired vehicle GPS trackers.
 * Automatically pauses/resumes client sockets on high/low water-mark backpressure signals.
 */
export class TcpTelemetryServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly core: TelemetryIngestorCore;
  private readonly logger: AppLogger;
  private readonly tlsOptions?: TlsOptions;
  private readonly maxLineBytes: number;
  private readonly socketIdleTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly sendAck: boolean;

  private server: Server | null = null;
  private readonly activeSockets = new Set<Socket>();
  private boundPort: number | null = null;

  private readonly onHighWater = (): void => {
    for (const sock of this.activeSockets) {
      sock.pause();
    }
  };

  private readonly onLowWater = (): void => {
    for (const sock of this.activeSockets) {
      sock.resume();
    }
  };

  constructor(options: TcpTelemetryServerOptions) {
    this.host = options.host;
    this.requestedPort = options.port;
    this.core = options.core;
    this.logger = options.logger;
    this.tlsOptions = options.tlsOptions;
    this.maxLineBytes = options.maxLineBytes ?? 16_384;
    this.socketIdleTimeoutMs = options.socketIdleTimeoutMs ?? 120_000;
    this.maxConnections = options.maxConnections ?? 1000;
    this.sendAck = options.sendAck ?? true;
  }

  public getBoundPort(): number {
    if (this.boundPort === null) {
      throw new Error('TcpTelemetryServer has not started listening yet');
    }
    return this.boundPort;
  }

  public getActiveConnectionCount(): number {
    return this.activeSockets.size;
  }

  private attachSocket(socket: Socket): void {
    if (this.activeSockets.size >= this.maxConnections) {
      socket.destroy();
      return;
    }

    this.activeSockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(this.socketIdleTimeoutMs);

    if (this.core.isBackpressured()) {
      socket.pause();
    }

    let carryBuffer = '';
    let sessionToken: string | undefined;
    let sessionSchoolId: string | undefined;
    let sessionBusId: string | undefined;
    let processingChain = Promise.resolve();

    const handleLine = async (trimmedLine: string): Promise<void> => {
      if (!trimmedLine) {
        return;
      }

      // Support optional connection-level AUTH handshake line: {"type":"HELLO","school_id":...,"bus_id":...,"token":...}
      if (trimmedLine.includes('"HELLO"')) {
        try {
          const hello = JSON.parse(trimmedLine) as Record<string, unknown>;
          if (hello['type'] === 'HELLO') {
            if (typeof hello['token'] === 'string') sessionToken = hello['token'];
            if (typeof hello['school_id'] === 'string') sessionSchoolId = hello['school_id'];
            if (typeof hello['bus_id'] === 'string') sessionBusId = hello['bus_id'];
            if (this.sendAck && !socket.destroyed) {
              socket.write('{"ok":true,"type":"HELLO_ACK"}\n');
            }
            return;
          }
        } catch {
          // Fall through to standard frame handling which records malformed JSON
        }
      }

      const result = await this.core.ingestRawFrame(trimmedLine, {
        transport: 'tcp',
        ...(sessionSchoolId ? { expectedSchoolId: sessionSchoolId } : {}),
        ...(sessionBusId ? { expectedBusId: sessionBusId } : {}),
        ...(sessionToken ? { sessionToken } : {}),
      });

      if (this.sendAck && !socket.destroyed && socket.writable) {
        const reply = result.accepted
          ? JSON.stringify({ ok: true, messageId: result.messageId, seq: result.seq }) + '\n'
          : JSON.stringify({ ok: false, code: result.code }) + '\n';
        socket.write(reply);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      carryBuffer += chunk.toString('utf8');

      if (carryBuffer.length > this.maxLineBytes && !carryBuffer.includes('\n')) {
        this.logger.warn('Destroying TCP tracker socket exceeding maxLineBytes without newline');
        socket.destroy();
        return;
      }

      let newlineIdx = carryBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = carryBuffer.slice(0, newlineIdx).trim();
        carryBuffer = carryBuffer.slice(newlineIdx + 1);

        if (Buffer.byteLength(rawLine, 'utf8') > this.maxLineBytes) {
          if (this.sendAck && !socket.destroyed) {
            socket.write('{"ok":false,"code":"OVERSIZED_OR_EMPTY_FRAME"}\n');
          }
        } else if (rawLine.length > 0) {
          processingChain = processingChain
            .then(() => handleLine(rawLine))
            .catch((err: unknown) => {
              this.logger.error({ err }, 'Unexpected error processing TCP telemetry line');
            });
        }

        newlineIdx = carryBuffer.indexOf('\n');
      }
    });

    socket.on('timeout', () => {
      socket.destroy();
    });

    socket.on('error', (err) => {
      this.logger.debug({ err }, 'TCP tracker socket error');
    });

    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
  }

  public async start(): Promise<number> {
    if (this.server) {
      return this.getBoundPort();
    }

    this.core.buffer.on('highWater', this.onHighWater);
    this.core.buffer.on('lowWater', this.onLowWater);

    const srv = this.tlsOptions
      ? createTlsServer(this.tlsOptions, (tlsSocket) => this.attachSocket(tlsSocket))
      : createNetServer((netSocket) => this.attachSocket(netSocket));

    srv.maxConnections = this.maxConnections;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off('error', onError);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(this.requestedPort, this.host);
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected non-IP address binding on TcpTelemetryServer');
    }

    this.server = srv;
    this.boundPort = addr.port;
    this.logger.info({ host: this.host, port: this.boundPort }, 'TCP telemetry server listening');
    return this.boundPort;
  }

  public async stop(): Promise<void> {
    this.core.buffer.off('highWater', this.onHighWater);
    this.core.buffer.off('lowWater', this.onLowWater);

    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    if (!this.server) {
      return;
    }

    const srv = this.server;
    this.server = null;
    this.boundPort = null;

    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
