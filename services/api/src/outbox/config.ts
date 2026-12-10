import { z } from "zod";
import { postgresEnvironment, redisEnvironment } from "../config/env.js";

const integer = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));

export const dispatcherEnvironment = z.object({
  ...postgresEnvironment.shape,
  ...redisEnvironment.shape,
  OUTBOX_BATCH_SIZE: integer(1, 50).default(5),
  OUTBOX_LEASE_MS: integer(10_000, 300_000).default(30_000),
  OUTBOX_POLL_MS: integer(100, 60_000).default(1_000),
  OUTBOX_RECONCILE_MS: integer(1_000, 3_600_000).default(60_000),
  OUTBOX_MAX_ATTEMPTS: integer(1, 20).default(8),
});

export type DispatcherEnvironment = z.infer<typeof dispatcherEnvironment>;

export const notificationWorkerEnvironment = z.object({
  ...postgresEnvironment.shape,
  ...redisEnvironment.shape,
  NOTIFICATION_WORKER_CONCURRENCY: integer(1, 8).default(2),
});

export type NotificationWorkerEnvironment = z.infer<typeof notificationWorkerEnvironment>;

export const reminderSchedulerEnvironment = z.object({
  ...postgresEnvironment.shape,
  REMINDER_POLL_MS: integer(60_000, 3_600_000).default(300_000),
  REMINDER_BATCH_SIZE: integer(1, 500).default(500),
  REMINDER_ORGANIZATION_BATCH_SIZE: integer(1, 50).default(50),
  REMINDER_CATCHUP_MS: integer(60_000, 86_400_000).default(86_400_000),
});
export type ReminderSchedulerEnvironment = z.infer<typeof reminderSchedulerEnvironment>;

export const analyticsSchedulerEnvironment = z.object({
  ...postgresEnvironment.shape,
  ANALYTICS_SCHEDULER_POLL_MS: integer(60_000, 3_600_000).default(300_000),
  ANALYTICS_SCHEDULER_BATCH_SIZE: integer(1, 500).default(100),
  ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE: integer(1, 50).default(50),
});
export type AnalyticsSchedulerEnvironment = z.infer<typeof analyticsSchedulerEnvironment>;

export const analyticsDispatcherEnvironment = z.object({
  ...postgresEnvironment.shape,
  ...redisEnvironment.shape,
  ANALYTICS_DISPATCHER_BATCH_SIZE: integer(1, 50).default(5),
  ANALYTICS_DISPATCHER_LEASE_MS: integer(10_000, 300_000).default(60_000),
  ANALYTICS_DISPATCHER_POLL_MS: integer(100, 60_000).default(1_000),
  ANALYTICS_DISPATCHER_RECONCILE_MS: integer(1_000, 3_600_000).default(60_000),
});
export type AnalyticsDispatcherEnvironment = z.infer<typeof analyticsDispatcherEnvironment>;

export const analyticsWorkerEnvironment = z.object({
  ...postgresEnvironment.shape,
  ...redisEnvironment.shape,
  ANALYTICS_BASE_URL: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:8000"),
  ANALYTICS_INTERNAL_SECRET: z.string().min(32),
  ANALYTICS_WORKER_CONCURRENCY: integer(1, 8).default(2),
  ANALYTICS_HTTP_TIMEOUT_MS: integer(1_000, 30_000).default(5_000),
  ANALYTICS_RETRY_BASE_MS: integer(100, 300_000).default(30_000),
  ANALYTICS_RETRY_MAX_MS: integer(1_000, 3_600_000).default(900_000),
});
export type AnalyticsWorkerEnvironment = z.infer<typeof analyticsWorkerEnvironment>;
