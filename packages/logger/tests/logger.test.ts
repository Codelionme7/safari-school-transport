import { Writable } from 'node:stream';
import { ForbiddenError } from '@repo/errors';
import { describe, expect, it } from 'vitest';
import {
  createChildLogger,
  createLogger,
  redactPiiInString,
  sanitizeLogValue,
  withLogContext,
} from '../src/index.js';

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

describe('@repo/logger', () => {
  it('writes valid structured JSON with service metadata and redacts PII & secrets', () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({
      service: 'api-gateway',
      version: '0.1.0',
      env: 'test',
      destination: sink.stream,
    });

    logger.info(
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        guardianPhone: '+254712345678',
        guardianEmail: 'parent@example.org',
        studentName: 'Synthetic Child',
        nested: {
          jwtSecret: 'super-secret-value-that-must-be-hidden',
          apiKey: 'live_api_key_999',
        },
        location: { lat: -1.2921, lng: 36.8219 },
      },
      'Dispatched alert to parent@example.org at +254712345678 with Bearer abcdef12345',
    );

    const records = sink.getRecords();
    expect(records).toHaveLength(1);
    const entry = records[0]!;

    expect(entry['service']).toBe('api-gateway');
    expect(entry['level']).toBe('info');
    expect(entry['guardianPhone']).toBe('[REDACTED]');
    expect(entry['guardianEmail']).toBe('[REDACTED]');
    expect(entry['studentName']).toBe('[REDACTED]');
    expect((entry['nested'] as Record<string, unknown>)['jwtSecret']).toBe('[REDACTED]');
    expect((entry['nested'] as Record<string, unknown>)['apiKey']).toBe('[REDACTED]');
    expect(entry['location']).toEqual({ lat: -1.2921, lng: 36.8219 });

    const rawOutput = JSON.stringify(entry);
    expect(rawOutput).not.toContain('parent@example.org');
    expect(rawOutput).not.toContain('+254712345678');
    expect(rawOutput).not.toContain('super-secret-value-that-must-be-hidden');
    expect(rawOutput).not.toContain('abcdef12345');
  });

  it('redacts inline PII, JWTs, and DB URL credentials while preserving UUIDs and timestamps', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-01-15T07:30:00.000Z';
    const input = [
      `event=${uuid}`,
      `at=${timestamp}`,
      'coords=-1.2921,36.8219',
      'db=postgresql://safari:superpass@localhost:5432/safari_transport',
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'contact=guardian@school.org',
      'tel=+254 712 345 678',
    ].join(' ');

    const redacted = redactPiiInString(input);
    expect(redacted).toContain(uuid);
    expect(redacted).toContain(timestamp);
    expect(redacted).toContain('-1.2921,36.8219');
    expect(redacted).not.toContain('superpass');
    expect(redacted).not.toContain('guardian@school.org');
    expect(redacted).not.toContain('712 345 678');
    expect(redacted).toContain('[REDACTED_JWT]');
    expect(redacted).toContain('[REDACTED_EMAIL]');
    expect(redacted).toContain('[REDACTED_PHONE]');
  });

  it('propagates AsyncLocalStorage tenant and correlation context across async calls', async () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({
      service: 'telemetry-ingestor',
      destination: sink.stream,
    });

    await withLogContext(
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        correlationId: '99999999-9999-4999-8999-999999999999',
      },
      async () => {
        await Promise.resolve();
        const child = createChildLogger(logger, { component: 'mqtt-consumer', apiKey: 'secret' });
        child.warn('Telemetry frame processed');
      },
    );

    const records = sink.getRecords();
    expect(records).toHaveLength(1);
    const entry = records[0]!;
    expect(entry['tenantId']).toBe('11111111-1111-4111-8111-111111111111');
    expect(entry['correlationId']).toBe('99999999-9999-4999-8999-999999999999');
    expect(entry['component']).toBe('mqtt-consumer');
    expect(entry['apiKey']).toBe('[REDACTED]');
  });

  it('handles circular references and AppError instances safely', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular['self'] = circular;
    const sanitized = sanitizeLogValue(circular) as Record<string, unknown>;
    expect(sanitized['self']).toBe('[Circular]');

    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'safety-engine', destination: sink.stream });
    const err = new ForbiddenError('Tenant access denied for +254712345678', {
      tenantId: '11111111-1111-4111-8111-111111111111',
    });
    logger.error({ err }, 'Request rejected');

    const records = sink.getRecords();
    expect(records).toHaveLength(1);
    const serialized = JSON.stringify(records[0]);
    expect(serialized).toContain('FORBIDDEN');
    expect(serialized).not.toContain('+254712345678');
  });
});
