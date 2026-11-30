import type { AppLogger } from '@repo/logger';
import type { TelemetryEvent } from '@repo/types';
import { connectAsync, type MqttClient } from 'mqtt';
import {
  type FleetSimulatorOptions,
  type GeneratedTelemetryFrame,
  SyntheticFleetSimulator,
} from './generator.js';

export interface TelemetryPublisher {
  connect(): Promise<void>;
  publish(topic: string, event: TelemetryEvent): Promise<void>;
  disconnect(): Promise<void>;
}

export interface MqttPublisherOptions {
  readonly brokerUrl: string;
  readonly username: string;
  readonly password: string;
  readonly clientIdPrefix: string;
  readonly keepaliveSeconds: number;
  readonly reconnectPeriodMs: number;
  readonly logger: AppLogger;
}

export class MqttTelemetryPublisher implements TelemetryPublisher {
  private client: MqttClient | null = null;

  constructor(private readonly options: MqttPublisherOptions) {}

  public async connect(): Promise<void> {
    const clientId = `${this.options.clientIdPrefix}-sim-${process.pid}`;
    this.client = await connectAsync(this.options.brokerUrl, {
      clientId,
      username: this.options.username,
      password: this.options.password,
      keepalive: this.options.keepaliveSeconds,
      reconnectPeriod: this.options.reconnectPeriodMs,
      clean: true,
    });
    this.options.logger.info(
      { clientId, brokerUrl: this.options.brokerUrl },
      'Connected synthetic telemetry publisher to MQTT broker',
    );
  }

  public async publish(topic: string, event: TelemetryEvent): Promise<void> {
    if (!this.client) {
      throw new Error('MqttTelemetryPublisher is not connected');
    }
    await this.client.publishAsync(topic, JSON.stringify(event), { qos: 1, retain: false });
  }

  public async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.endAsync();
      this.client = null;
    }
  }
}

export class DryRunTelemetryPublisher implements TelemetryPublisher {
  public readonly published: Array<{ topic: string; event: TelemetryEvent }> = [];

  constructor(private readonly logger: AppLogger) {}

  public async connect(): Promise<void> {
    this.logger.info('Initialized dry-run synthetic telemetry publisher');
  }

  public async publish(topic: string, event: TelemetryEvent): Promise<void> {
    this.published.push({ topic, event });
    this.logger.info(
      {
        topic,
        eventId: event.eventId,
        tenantId: event.tenantId,
        busId: event.busId,
        speedKmh: event.speedKmh,
        doorState: event.doorState,
        panicButtonPressed: event.panicButtonPressed,
        synthetic: event.synthetic,
      },
      'Dry-run synthetic telemetry frame emitted',
    );
  }

  public async disconnect(): Promise<void> {
    this.logger.info(
      { totalEmitted: this.published.length },
      'Closed dry-run synthetic telemetry publisher',
    );
  }
}

export interface SimulationRunOptions extends FleetSimulatorOptions {
  readonly ticks: number;
  readonly publisher: TelemetryPublisher;
  readonly logger: AppLogger;
  readonly signal?: AbortSignal;
}

export interface SimulationSummary {
  readonly busCount: number;
  readonly ticksCompleted: number;
  readonly eventsPublished: number;
  readonly anomaliesInjected: number;
  readonly lastFrames: GeneratedTelemetryFrame[];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runTelemetrySimulation(
  options: SimulationRunOptions,
): Promise<SimulationSummary> {
  const simulator = new SyntheticFleetSimulator(options);
  const infinite = options.ticks === 0;
  let ticksCompleted = 0;
  let eventsPublished = 0;
  let anomaliesInjected = 0;
  let lastFrames: GeneratedTelemetryFrame[] = [];

  await options.publisher.connect();
  try {
    while ((infinite || ticksCompleted < options.ticks) && !options.signal?.aborted) {
      const frames = simulator.nextTick();
      for (const frame of frames) {
        await options.publisher.publish(frame.topic, frame.event);
        eventsPublished += 1;
        if (frame.anomalyInjected !== null) {
          anomaliesInjected += 1;
          options.logger.warn(
            {
              tenantId: frame.event.tenantId,
              busId: frame.event.busId,
              anomaly: frame.anomalyInjected,
            },
            'Injected synthetic telemetry anomaly',
          );
        }
      }
      lastFrames = frames;
      ticksCompleted += 1;

      if ((infinite || ticksCompleted < options.ticks) && !options.signal?.aborted) {
        await sleep(simulator.intervalMs, options.signal);
      }
    }
  } finally {
    await options.publisher.disconnect();
  }

  return {
    busCount: simulator.getBusCount(),
    ticksCompleted,
    eventsPublished,
    anomaliesInjected,
    lastFrames,
  };
}
