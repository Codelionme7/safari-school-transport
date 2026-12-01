import { loadConfig } from '@repo/config';
import { ValidationError } from '@repo/errors';
import { createLogger } from '@repo/logger';
import { runMultiBusIngestionLoadTest } from './load-test.js';

export interface LoadTestCliArgs {
  buses: number;
  schools: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  durationMs: number;
  selfContained: boolean;
}

function readNext(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith('--')) {
    throw new ValidationError(`Flag ${flag} requires a value`);
  }
  return val;
}

export function parseLoadTestCliArgs(argv: readonly string[]): LoadTestCliArgs {
  const out: LoadTestCliArgs = {
    buses: 48,
    schools: 4,
    minIntervalMs: 5000,
    maxIntervalMs: 10000,
    durationMs: 16000,
    selfContained: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    switch (arg) {
      case '--self-contained':
        out.selfContained = true;
        break;
      case '--buses':
        out.buses = Number(readNext(argv, i, arg));
        i += 1;
        break;
      case '--schools':
        out.schools = Number(readNext(argv, i, arg));
        i += 1;
        break;
      case '--min-interval-ms':
        out.minIntervalMs = Number(readNext(argv, i, arg));
        i += 1;
        break;
      case '--max-interval-ms':
        out.maxIntervalMs = Number(readNext(argv, i, arg));
        i += 1;
        break;
      case '--duration-ms':
        out.durationMs = Number(readNext(argv, i, arg));
        i += 1;
        break;
      default:
        throw new ValidationError(`Unknown load-test flag: ${arg}`);
    }
  }

  return out;
}

async function main(): Promise<void> {
  const args = parseLoadTestCliArgs(process.argv.slice(2));
  const logger = createLogger({
    service: 'telemetry-load-test',
    env: process.env['NODE_ENV'] ?? 'development',
    level: 'info',
  });

  if (args.selfContained) {
    const report = await runMultiBusIngestionLoadTest({
      busCount: args.buses,
      schoolCount: args.schools,
      minIntervalMs: args.minIntervalMs,
      maxIntervalMs: args.maxIntervalMs,
      durationMs: args.durationMs,
      selfContained: true,
      logger,
    });
    logger.info({ report }, 'Self-contained multi-bus telemetry load test completed');
    return;
  }

  const config = loadConfig();
  const report = await runMultiBusIngestionLoadTest({
    busCount: args.buses,
    schoolCount: args.schools,
    minIntervalMs: args.minIntervalMs,
    maxIntervalMs: args.maxIntervalMs,
    durationMs: args.durationMs,
    selfContained: false,
    redisConfig: {
      url: config.redis.url,
      password: config.redis.password,
      tlsEnabled: config.redis.tlsEnabled,
      keyPrefix: config.redis.keyPrefix,
    },
    mqttConfig: {
      brokerUrl: config.mqtt.brokerUrl,
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientIdPrefix: config.mqtt.clientIdPrefix,
      topicPrefix: config.mqtt.topicPrefix,
    },
    logger,
  });

  logger.info({ report }, 'Live MQTT + TCP + Redis Streams multi-bus load test completed');
  if (report.framesConsumedAndAcked !== report.framesPublishedToStream) {
    throw new Error(
      `Expected 100% stream consumption (${report.framesConsumedAndAcked} !== ${report.framesPublishedToStream})`,
    );
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('load-test-cli.ts') || process.argv[1].endsWith('load-test-cli.js'));

if (isDirectRun) {
  void main();
}
