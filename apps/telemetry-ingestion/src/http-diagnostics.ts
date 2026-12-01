import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { TelemetryIngestorCore } from './ingestor-core.js';

export interface HttpDiagnosticsOptions {
  readonly host: string;
  readonly port: number;
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly core: TelemetryIngestorCore;
}

/**
 * Lightweight HTTP probe server exposing `/healthz` and `/metrics` for edge ingestion observability.
 */
export class HttpDiagnosticsServer {
  private readonly options: HttpDiagnosticsOptions;
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: HttpDiagnosticsOptions) {
    this.options = options;
  }

  public getBoundPort(): number {
    if (this.boundPort === null) {
      throw new Error('HttpDiagnosticsServer has not started listening yet');
    }
    return this.boundPort;
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');

    if (req.method === 'GET' && req.url === '/healthz') {
      const metrics = this.options.core.getMetrics();
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          status: metrics.backpressureActive ? 'degraded' : 'ok',
          service: this.options.serviceName,
          version: this.options.serviceVersion,
          backpressureActive: metrics.backpressureActive,
          queued: metrics.buffer.queued,
          checkedAt: new Date().toISOString(),
        }),
      );
      return;
    }

    if (req.method === 'GET' && req.url === '/metrics') {
      res.statusCode = 200;
      res.end(JSON.stringify(this.options.core.getMetrics()));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  }

  public async start(): Promise<number> {
    if (this.server) {
      return this.getBoundPort();
    }

    const srv = createServer((req, res) => this.handleRequest(req, res));
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.options.port, this.options.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected non-IP address binding on HttpDiagnosticsServer');
    }

    this.server = srv;
    this.boundPort = addr.port;
    return this.boundPort;
  }

  public async stop(): Promise<void> {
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
