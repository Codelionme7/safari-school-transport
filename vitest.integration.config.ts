import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@repo/types': resolve(import.meta.dirname, 'packages/types/src/index.ts'),
      '@repo/errors': resolve(import.meta.dirname, 'packages/errors/src/index.ts'),
      '@repo/config': resolve(import.meta.dirname, 'packages/config/src/index.ts'),
      '@repo/db': resolve(import.meta.dirname, 'packages/db/src/index.ts'),
      '@repo/auth': resolve(import.meta.dirname, 'packages/auth/src/index.ts'),
      '@repo/logger': resolve(import.meta.dirname, 'packages/logger/src/index.ts'),
      '@repo/telemetry-pipeline': resolve(
        import.meta.dirname,
        'packages/telemetry-pipeline/src/index.ts',
      ),
      '@repo/journey-engine': resolve(import.meta.dirname, 'packages/journey-engine/src/index.ts'),
      '@repo/notifications': resolve(import.meta.dirname, 'packages/notifications/src/index.ts'),
      '@repo/api': resolve(import.meta.dirname, 'apps/api/src/index.ts'),
      '@repo/telemetry-ingestion': resolve(
        import.meta.dirname,
        'apps/telemetry-ingestion/src/index.ts',
      ),
      '@repo/journey-worker': resolve(import.meta.dirname, 'apps/journey-worker/src/index.ts'),
      '@repo/notification-worker': resolve(
        import.meta.dirname,
        'apps/notification-worker/src/index.ts',
      ),
      '@repo/telemetry-generator': resolve(
        import.meta.dirname,
        'tools/telemetry-generator/src/index.ts',
      ),
      '@repo/healthcheck': resolve(import.meta.dirname, 'tools/healthcheck/src/index.ts'),
      '@repo/retention-worker': resolve(import.meta.dirname, 'tools/retention-worker/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20000,
  },
});
