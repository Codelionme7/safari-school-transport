import { Writable } from 'node:stream';
import { createLogger } from '@repo/logger';
import { TelemetryEventSchema, parseTelemetryTopic } from '@repo/types';
import { describe, expect, it } from 'vitest';
import {
  DryRunTelemetryPublisher,
  SyntheticFleetSimulator,
  parseCliArgs,
  parseLoadTestCliArgs,
  runMultiBusIngestionLoadTest,
  runTelemetrySimulation,
} from '../src/index.js';

function createNullLogger() {
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  return createLogger({ service: 'telemetry-test', destination: sink });
}

describe('@repo/telemetry-generator', () => {
  it('generates deterministic, schema-valid synthetic telemetry events and topics', () => {
    const fixedTime = new Date('2026-01-15T07:30:00.000Z');
    const simA = new SyntheticFleetSimulator({ busCount: 2, seed: 101, anomalyRate: 0 });
    const simB = new SyntheticFleetSimulator({ busCount: 2, seed: 101, anomalyRate: 0 });

    const framesA = simA.nextTick(fixedTime);
    const framesB = simB.nextTick(fixedTime);

    expect(framesA).toHaveLength(2);
    expect(framesA).toEqual(framesB);

    for (const frame of framesA) {
      const parsedEvent = TelemetryEventSchema.parse(frame.event);
      expect(parsedEvent.synthetic).toBe(true);
      expect(frame.anomalyInjected).toBeNull();

      const parsedTopic = parseTelemetryTopic(frame.topic);
      expect(parsedTopic).toEqual({
        tenantId: parsedEvent.tenantId,
        busId: parsedEvent.busId,
      });

      const serialized = JSON.stringify(parsedEvent);
      expect(serialized).not.toMatch(/@/);
      expect(serialized).not.toContain('studentName');
      expect(serialized).not.toContain('guardianPhone');
    }
  });

  it('injects anomalies reliably when anomalyRate=1', () => {
    const sim = new SyntheticFleetSimulator({ busCount: 4, seed: 7, anomalyRate: 1 });
    const frames = sim.nextTick(new Date('2026-01-15T07:35:00.000Z'));

    expect(frames.every((f) => f.anomalyInjected !== null)).toBe(true);
    expect(frames.every((f) => TelemetryEventSchema.safeParse(f.event).success)).toBe(true);
  });

  it('runs a multi-tick dry-run simulation without external broker dependencies', async () => {
    const logger = createNullLogger();
    const publisher = new DryRunTelemetryPublisher(logger);

    const summary = await runTelemetrySimulation({
      busCount: 3,
      ticks: 4,
      intervalMs: 0,
      seed: 42,
      anomalyRate: 0.25,
      publisher,
      logger,
    });

    expect(summary.busCount).toBe(3);
    expect(summary.ticksCompleted).toBe(4);
    expect(summary.eventsPublished).toBe(12);
    expect(publisher.published).toHaveLength(12);
  });

  it('parses CLI flags cleanly', () => {
    const parsed = parseCliArgs([
      '--buses',
      '5',
      '--ticks',
      '20',
      '--interval-ms',
      '500',
      '--seed',
      '99',
      '--anomaly-rate',
      '0.1',
      '--dry-run',
    ]);
    expect(parsed).toEqual({
      buses: 5,
      ticks: 20,
      intervalMs: 500,
      seed: 99,
      anomalyRate: 0.1,
      dryRun: true,
      help: false,
    });
  });

  it('simulates 36 buses streaming authenticated & encrypted telemetry over TCP into Redis Streams', async () => {
    const cliParsed = parseLoadTestCliArgs([
      '--buses',
      '36',
      '--schools',
      '3',
      '--min-interval-ms',
      '5000',
      '--max-interval-ms',
      '10000',
      '--duration-ms',
      '15000',
      '--self-contained',
    ]);
    expect(cliParsed.buses).toBe(36);
    expect(cliParsed.minIntervalMs).toBe(5000);
    expect(cliParsed.maxIntervalMs).toBe(10000);

    const report = await runMultiBusIngestionLoadTest({
      busCount: 36,
      schoolCount: 3,
      minIntervalMs: 25,
      maxIntervalMs: 45,
      durationMs: 140,
      encryptRatio: 0.5,
      selfContained: true,
      logger: createNullLogger(),
    });

    expect(report.busCount).toBe(36);
    expect(report.framesSent).toBeGreaterThanOrEqual(72);
    expect(report.framesEncrypted).toBeGreaterThan(0);
    expect(report.framesPublishedToStream).toBe(report.framesSent);
    expect(report.framesConsumedAndAcked).toBe(report.framesPublishedToStream);
    expect(report.droppedBackpressure).toBe(0);
  });
});
