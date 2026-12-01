import type { AppLogger } from '@repo/logger';
import { parseTelemetryTopic } from '@repo/types';
import { connectAsync, type MqttClient } from 'mqtt';
import type { TelemetryIngestorCore } from './ingestor-core.js';

export interface MqttTelemetrySubscriberOptions {
  readonly brokerUrl: string;
  readonly username: string;
  readonly password: string;
  readonly clientIdPrefix: string;
  readonly topicPrefix: string;
  readonly keepaliveSeconds: number;
  readonly reconnectPeriodMs: number;
  readonly core: TelemetryIngestorCore;
  readonly logger: AppLogger;
}

/**
 * Authenticated MQTT subscriber ingesting `<prefix>/tenants/+/buses/+/telemetry` frames
 * with topic-to-payload tenant isolation checks.
 */
export class MqttTelemetrySubscriber {
  private readonly options: MqttTelemetrySubscriberOptions;
  private client: MqttClient | null = null;
  private malformedTopicCount = 0;

  constructor(options: MqttTelemetrySubscriberOptions) {
    this.options = options;
  }

  public getMalformedTopicCount(): number {
    return this.malformedTopicCount;
  }

  public async start(): Promise<void> {
    if (this.client) {
      return;
    }

    const clientId = `${this.options.clientIdPrefix}-ingest-${process.pid}-${Math.random()
      .toString(16)
      .slice(2, 8)}`;

    const client = await connectAsync(this.options.brokerUrl, {
      clientId,
      username: this.options.username,
      password: this.options.password,
      keepalive: this.options.keepaliveSeconds,
      reconnectPeriod: this.options.reconnectPeriodMs,
      clean: true,
    });

    const wildcardTopic = `${this.options.topicPrefix.replace(/^\/+|\/+$/g, '')}/tenants/+/buses/+/telemetry`;

    client.on('message', (topic: string, payload: Buffer) => {
      const parsedTopic = parseTelemetryTopic(topic, this.options.topicPrefix);
      if (!parsedTopic) {
        this.malformedTopicCount += 1;
        return;
      }

      void this.options.core
        .ingestRawFrame(payload, {
          transport: 'mqtt',
          expectedSchoolId: parsedTopic.tenantId,
          expectedBusId: parsedTopic.busId,
        })
        .catch((err: unknown) => {
          this.options.logger.error(
            { err, topic },
            'Unexpected error ingesting MQTT telemetry frame',
          );
        });
    });

    client.on('error', (err) => {
      this.options.logger.error({ err }, 'MQTT ingestion client error');
    });

    await client.subscribeAsync(wildcardTopic, { qos: 1 });
    this.client = client;
    this.options.logger.info({ wildcardTopic, clientId }, 'MQTT telemetry subscriber active');
  }

  public async stop(): Promise<void> {
    if (!this.client) {
      return;
    }
    const active = this.client;
    this.client = null;
    await active.endAsync();
  }
}

/**
 * Publishes one or more raw MQTT payloads (QoS 1) and disconnects cleanly.
 */
export async function publishRawMqttFrames(params: {
  brokerUrl: string;
  username: string;
  password: string;
  clientIdPrefix?: string;
  messages: ReadonlyArray<{ topic: string; payload: string | Buffer }>;
}): Promise<void> {
  const clientId = `${params.clientIdPrefix ?? 'safari-pub'}-${process.pid}-${Math.random()
    .toString(16)
    .slice(2, 8)}`;
  const client = await connectAsync(params.brokerUrl, {
    clientId,
    username: params.username,
    password: params.password,
    clean: true,
    connectTimeout: 3000,
  });

  try {
    for (const msg of params.messages) {
      await client.publishAsync(msg.topic, msg.payload, { qos: 1 });
    }
  } finally {
    await client.endAsync();
  }
}
