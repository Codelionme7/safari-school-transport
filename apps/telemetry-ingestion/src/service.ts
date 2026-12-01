import type { AppLogger } from '@repo/logger';
import {
  type RedisStreamDriver,
  TelemetryPayloadNormalizer,
  TelemetryStreamProducer,
  type TrackerRegistry,
} from '@repo/telemetry-pipeline';
import { HttpDiagnosticsServer } from './http-diagnostics.js';
import { TelemetryIngestorCore } from './ingestor-core.js';
import { MqttTelemetrySubscriber, type MqttTelemetrySubscriberOptions } from './mqtt-subscriber.js';
import { TcpTelemetryServer } from './tcp-server.js';

export interface TelemetryIngestionServiceOptions {
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly encryptionKeyHex: string;
  readonly streamKey: string;
  readonly consumerGroup: string;
  readonly streamMaxLen?: number;
  readonly maxSpeedCapKmh?: number;
  readonly queueCapacity?: number;
  readonly highWaterMark?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  readonly registry: TrackerRegistry;
  readonly streamDriver: RedisStreamDriver;
  readonly logger: AppLogger;
  readonly tcp?: {
    readonly enabled?: boolean;
    readonly host: string;
    readonly port: number;
    readonly sendAck?: boolean;
    readonly maxLineBytes?: number;
  };
  readonly mqtt?: Omit<MqttTelemetrySubscriberOptions, 'core' | 'logger'> & {
    readonly enabled?: boolean;
  };
  readonly diagnostics?: {
    readonly enabled?: boolean;
    readonly host: string;
    readonly port: number;
  };
}

export interface RunningTelemetryEndpoints {
  readonly tcpPort: number | null;
  readonly httpPort: number | null;
  readonly mqttConnected: boolean;
}

/**
 * Full edge telemetry ingestion service combining TCP/TLS NDJSON, MQTT, bounded micro-batch
 * backpressure, and Redis Streams consumer-group initialization.
 */
export class TelemetryIngestionService {
  public readonly core: TelemetryIngestorCore;
  public readonly tcpServer: TcpTelemetryServer | null;
  public readonly mqttSubscriber: MqttTelemetrySubscriber | null;
  public readonly diagnosticsServer: HttpDiagnosticsServer | null;
  private readonly streamDriver: RedisStreamDriver;
  private readonly streamKey: string;
  private readonly consumerGroup: string;
  private readonly logger: AppLogger;

  constructor(options: TelemetryIngestionServiceOptions) {
    this.streamDriver = options.streamDriver;
    this.streamKey = options.streamKey;
    this.consumerGroup = options.consumerGroup;
    this.logger = options.logger;

    const producer = new TelemetryStreamProducer({
      driver: options.streamDriver,
      streamKey: options.streamKey,
      maxLen: options.streamMaxLen ?? 100_000,
    });

    const normalizer = new TelemetryPayloadNormalizer({
      maxSpeedCapKmh: options.maxSpeedCapKmh ?? 240,
    });

    this.core = new TelemetryIngestorCore({
      registry: options.registry,
      producer,
      normalizer,
      encryptionKeyHex: options.encryptionKeyHex,
      queueCapacity: options.queueCapacity,
      highWaterMark: options.highWaterMark,
      batchSize: options.batchSize,
      flushIntervalMs: options.flushIntervalMs,
      logger: options.logger,
    });

    this.tcpServer =
      options.tcp && options.tcp.enabled !== false
        ? new TcpTelemetryServer({
            host: options.tcp.host,
            port: options.tcp.port,
            sendAck: options.tcp.sendAck,
            maxLineBytes: options.tcp.maxLineBytes,
            core: this.core,
            logger: options.logger,
          })
        : null;

    this.mqttSubscriber =
      options.mqtt && options.mqtt.enabled !== false
        ? new MqttTelemetrySubscriber({
            brokerUrl: options.mqtt.brokerUrl,
            username: options.mqtt.username,
            password: options.mqtt.password,
            clientIdPrefix: options.mqtt.clientIdPrefix,
            topicPrefix: options.mqtt.topicPrefix,
            keepaliveSeconds: options.mqtt.keepaliveSeconds,
            reconnectPeriodMs: options.mqtt.reconnectPeriodMs,
            core: this.core,
            logger: options.logger,
          })
        : null;

    this.diagnosticsServer =
      options.diagnostics && options.diagnostics.enabled !== false
        ? new HttpDiagnosticsServer({
            host: options.diagnostics.host,
            port: options.diagnostics.port,
            serviceName: options.serviceName,
            serviceVersion: options.serviceVersion,
            core: this.core,
          })
        : null;
  }

  public async start(): Promise<RunningTelemetryEndpoints> {
    await this.streamDriver.ensureConsumerGroup(this.streamKey, this.consumerGroup, '0');
    this.core.start();

    const tcpPort = this.tcpServer ? await this.tcpServer.start() : null;
    if (this.mqttSubscriber) {
      await this.mqttSubscriber.start();
    }
    const httpPort = this.diagnosticsServer ? await this.diagnosticsServer.start() : null;

    this.logger.info(
      {
        streamKey: this.streamKey,
        consumerGroup: this.consumerGroup,
        tcpPort,
        httpPort,
        mqttEnabled: Boolean(this.mqttSubscriber),
      },
      'Telemetry ingestion service started',
    );

    return {
      tcpPort,
      httpPort,
      mqttConnected: Boolean(this.mqttSubscriber),
    };
  }

  public async stop(): Promise<void> {
    if (this.mqttSubscriber) {
      await this.mqttSubscriber.stop();
    }
    if (this.tcpServer) {
      await this.tcpServer.stop();
    }
    if (this.diagnosticsServer) {
      await this.diagnosticsServer.stop();
    }
    await this.core.stop();
    this.logger.info('Telemetry ingestion service stopped cleanly');
  }
}
