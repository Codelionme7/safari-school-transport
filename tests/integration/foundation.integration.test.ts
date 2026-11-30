import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import { getRedactedConfigSnapshot, loadConfig, parseConfig } from '@repo/config';
import { ConfigValidationError, isAppError } from '@repo/errors';
import { runHealthcheck } from '@repo/healthcheck';
import { createLogger, withLogContext } from '@repo/logger';
import {
  DryRunTelemetryPublisher,
  runTelemetrySimulation,
} from '@repo/telemetry-generator';
import {
  HealthCheckResponseSchema,
  TelemetryEventSchema,
  parseTelemetryTopic,
} from '@repo/types';
import { describe, expect, it } from 'vitest';

function createMemoryLogSink() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });

  return {
    stream,
    getRaw(): string {
      return lines.join('');
    },
    getRecords(): Array<Record<string, unknown>> {
      return lines
        .join('')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

describe('Step 1 Foundation Integration', () => {
  const envExamplePath = resolve(import.meta.dirname, '../../.env.example');

  it('loads .env.example, initializes redacted logger, and runs synthetic telemetry pipeline', async () => {
    const config = loadConfig({ envFilePath: envExamplePath, env: {} });
    const sink = createMemoryLogSink();
    const logger = createLogger({
      service: config.app.serviceName,
      version: config.app.serviceVersion,
      env: config.app.env,
      level: config.app.logLevel,
      destination: sink.stream,
    });

    const snapshot = getRedactedConfigSnapshot(config);
    logger.info({ config: snapshot }, 'Bootstrapped foundation configuration');

    const publisher = new DryRunTelemetryPublisher(logger);
    const tenantId = '11111111-1111-4111-8111-111111111111';

    const summary = await withLogContext(
      { tenantId, correlationId: '99999999-9999-4999-8999-999999999999' },
      async () =>
        runTelemetrySimulation({
          busCount: 2,
          ticks: 3,
          intervalMs: 0,
          seed: 77,
          anomalyRate: 0.2,
          tenantId,
          topicPrefix: config.mqtt.topicPrefix,
          publisher,
          logger,
        }),
    );

    expect(summary.eventsPublished).toBe(6);
    expect(publisher.published).toHaveLength(6);

    for (const item of publisher.published) {
      expect(TelemetryEventSchema.safeParse(item.event).success).toBe(true);
      expect(parseTelemetryTopic(item.topic, config.mqtt.topicPrefix)).toEqual({
        tenantId: item.event.tenantId,
        busId: item.event.busId,
      });
    }

    const rawLogs = sink.getRaw();
    expect(rawLogs).not.toContain(config.security.jwtSecret);
    expect(rawLogs).not.toContain(config.security.encryptionKey);
    expect(rawLogs).not.toContain(config.mqtt.password);
    expect(rawLogs).not.toContain(config.redis.password);
    expect(rawLogs).not.toContain('safari_dev_pg_pass');

    const records = sink.getRecords();
    expect(records.length).toBeGreaterThanOrEqual(7);
  });

  it('logs ConfigValidationError cleanly without leaking invalid secrets when startup config fails', () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'startup-guard', destination: sink.stream });

    const leakedSecret = 'secret-that-must-not-appear-in-logs';
    let caught: unknown;
    try {
      parseConfig({ JWT_SECRET: leakedSecret });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    expect(isAppError(caught)).toBe(true);
    if (isAppError(caught)) {
      logger.fatal({ err: caught }, 'Startup failed due to invalid configuration');
      const httpEnvelope = caught.toHttpResponse();
      expect(httpEnvelope.error.code).toBe('CONFIG_VALIDATION_FAILED');
      expect(JSON.stringify(httpEnvelope)).not.toContain(leakedSecret);
    }

    expect(sink.getRaw()).not.toContain(leakedSecret);
  });

  it('validates healthcheck response contract against @repo/types and .env.example', async () => {
    const envContent = readFileSync(envExamplePath, 'utf8');
    expect(envContent).toContain('DATABASE_URL=');

    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'healthcheck-integration', destination: sink.stream });

    const report = await runHealthcheck({
      mode: 'static',
      envFilePath: envExamplePath,
      env: {},
      logger,
    });

    expect(HealthCheckResponseSchema.safeParse(report).success).toBe(true);
    expect(report.status).toBe('ok');
  });
});
