import { z } from 'zod';
import { IsoTimestampSchema } from './primitives.js';

export const DependencyStatusSchema = z.enum(['up', 'degraded', 'down']);
export type DependencyStatus = z.infer<typeof DependencyStatusSchema>;

export const DependencyCheckResultSchema = z.object({
  name: z.string().min(1),
  status: DependencyStatusSchema,
  latencyMs: z.number().finite().min(0),
  message: z.string().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type DependencyCheckResult = z.infer<typeof DependencyCheckResultSchema>;

export const OverallHealthStatusSchema = z.enum(['ok', 'degraded', 'unhealthy']);
export type OverallHealthStatus = z.infer<typeof OverallHealthStatusSchema>;

export const HealthCheckResponseSchema = z.object({
  status: OverallHealthStatusSchema,
  service: z.string().min(1),
  version: z.string().min(1),
  checkedAt: IsoTimestampSchema,
  uptimeSeconds: z.number().finite().min(0),
  dependencies: z.array(DependencyCheckResultSchema),
});
export type HealthCheckResponse = z.infer<typeof HealthCheckResponseSchema>;
