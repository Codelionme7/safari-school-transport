import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  'packages/*/vitest.config.ts',
  'apps/api/vitest.config.ts',
  'apps/telemetry-ingestion/vitest.config.ts',
  'tools/*/vitest.config.ts',
  'vitest.integration.config.ts',
]);
