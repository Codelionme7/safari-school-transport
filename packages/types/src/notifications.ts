import { z } from 'zod';
import { IsoTimestampSchema, UuidSchema } from './primitives.js';

export const NotificationChannelSchema = z.enum(['sms', 'push', 'email', 'webhook']);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

export const NotificationPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);
export type NotificationPriority = z.infer<typeof NotificationPrioritySchema>;

export const NotificationStatusSchema = z.enum([
  'queued',
  'dispatched',
  'delivered',
  'failed',
]);
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>;

export const NotificationDispatchSchema = z.object({
  notificationId: UuidSchema,
  tenantId: UuidSchema,
  recipientActorId: UuidSchema,
  channel: NotificationChannelSchema,
  priority: NotificationPrioritySchema,
  status: NotificationStatusSchema,
  templateKey: z.string().min(1).max(100),
  correlationId: UuidSchema,
  createdAt: IsoTimestampSchema,
  dispatchedAt: IsoTimestampSchema.optional(),
});
export type NotificationDispatch = z.infer<typeof NotificationDispatchSchema>;
