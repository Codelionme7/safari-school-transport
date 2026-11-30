import { loadConfig } from '@repo/config';
import { ValidationError } from '@repo/errors';
import { createLogger } from '@repo/logger';
import { DEFAULT_MQTT_TOPIC_PREFIX, UuidSchema } from '@repo/types';
import {
  DryRunTelemetryPublisher,
  MqttTelemetryPublisher,
  runTelemetrySimulation,
} from './publisher.js';

export interface ParsedCliArgs {
  buses: number;
  intervalMs: number;
  ticks: number;
  seed: number;
  anomalyRate: number;
  dryRun: boolean;
  tenantId?: string;
  help: boolean;
}

function readNextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new ValidationError(`Flag ${flag} requires a value`);
  }
  return value;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    buses: 3,
    intervalMs: 1000,
    ticks: 10,
    seed: 42,
    anomalyRate: 0.05,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;

    switch (arg) {
      case '--help':
      case '-h':
        parsed.help = true;
        break;
      case '--dry-run':
        parsed.dryRun = true;
        break;
      case '--buses':
        parsed.buses = Number(readNextValue(argv, i, arg));
        i += 1;
        break;
      case '--interval-ms':
        parsed.intervalMs = Number(readNextValue(argv, i, arg));
        i += 1;
        break;
      case '--ticks':
        parsed.ticks = Number(readNextValue(argv, i, arg));
        i += 1;
        break;
      case '--seed':
        parsed.seed = Number(readNextValue(argv, i, arg));
        i += 1;
        break;
      case '--anomaly-rate':
        parsed.anomalyRate = Number(readNextValue(argv, i, arg));
        i += 1;
        break;
      case '--tenant-id': {
        const tenant = readNextValue(argv, i, arg);
        parsed.tenantId = UuidSchema.parse(tenant);
        i += 1;
        break;
      }
      default:
        throw new ValidationError(`Unknown CLI flag: ${arg}`);
    }
  }

  return parsed;
}

function printHelp(): void {
  console.log(
    [
      'Safari School Transport — Synthetic Telemetry Generator',
      '',
      'Usage:',
      '  tsx src/cli.ts [options]',
      '',
      'Options:',
      '  --buses <n>           Number of synthetic buses (1-200, default: 3)',
      '  --interval-ms <ms>    Tick interval in milliseconds (default: 1000)',
      '  --ticks <n>           Number of ticks to emit (0 = continuous, default: 10)',
      '  --seed <n>            Deterministic PRNG seed (default: 42)',
      '  --anomaly-rate <0..1> Fraction of frames with injected anomalies (default: 0.05)',
      '  --tenant-id <uuid>    Synthetic tenant UUID override',
      '  --dry-run             Emit frames to structured logger without connecting to MQTT',
      '  --help                Show this message',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const controller = new AbortController();
  const handleSignal = () => controller.abort();
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  if (args.dryRun) {
    const logger = createLogger({
      service: 'telemetry-generator',
      env: process.env['NODE_ENV'] ?? 'development',
      level: 'info',
    });

    const summary = await runTelemetrySimulation({
      busCount: args.buses,
      intervalMs: args.intervalMs,
      ticks: args.ticks,
      seed: args.seed,
      anomalyRate: args.anomalyRate,
      tenantId: args.tenantId,
      topicPrefix: DEFAULT_MQTT_TOPIC_PREFIX,
      publisher: new DryRunTelemetryPublisher(logger),
      logger,
      signal: controller.signal,
    });

    logger.info(
      {
        busCount: summary.busCount,
        ticksCompleted: summary.ticksCompleted,
        eventsPublished: summary.eventsPublished,
        anomaliesInjected: summary.anomaliesInjected,
      },
      'Dry-run telemetry simulation completed',
    );
    return;
  }

  const config = loadConfig();
  const logger = createLogger({
    service: 'telemetry-generator',
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const publisher = new MqttTelemetryPublisher({
    brokerUrl: config.mqtt.brokerUrl,
    username: config.mqtt.username,
    password: config.mqtt.password,
    clientIdPrefix: config.mqtt.clientIdPrefix,
    keepaliveSeconds: config.mqtt.keepaliveSeconds,
    reconnectPeriodMs: config.mqtt.reconnectPeriodMs,
    logger,
  });

  const summary = await runTelemetrySimulation({
    busCount: args.buses,
    intervalMs: args.intervalMs,
    ticks: args.ticks,
    seed: args.seed,
    anomalyRate: args.anomalyRate,
    tenantId: args.tenantId,
    topicPrefix: config.mqtt.topicPrefix,
    publisher,
    logger,
    signal: controller.signal,
  });

  logger.info(
    {
      busCount: summary.busCount,
      ticksCompleted: summary.ticksCompleted,
      eventsPublished: summary.eventsPublished,
      anomaliesInjected: summary.anomaliesInjected,
    },
    'MQTT telemetry simulation completed',
  );
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js');
if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
