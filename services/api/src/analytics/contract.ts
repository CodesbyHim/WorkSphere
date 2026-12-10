import { z } from "zod";

export const analyticsQueueName = "worksphere-analytics";
export const analyticsJobName = "project-metrics";
export const analyticsPayload = z.object({
  version: z.literal(1),
  analyticsJobId: z.string().uuid(),
  organizationId: z.string().uuid(),
  projectId: z.string().uuid(),
  snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  metricVersion: z.literal(1),
}).strict();
export type AnalyticsPayload = z.infer<typeof analyticsPayload>;

export function analyticsJobId(payload: AnalyticsPayload) {
  return `analytics-${payload.analyticsJobId}`;
}

export function parseAnalyticsJob(job: { name: string; id?: string; data: unknown }): AnalyticsPayload | null {
  if (job.name !== analyticsJobName) return null;
  const parsed = analyticsPayload.safeParse(job.data);
  if (!parsed.success || job.id !== analyticsJobId(parsed.data)) return null;
  return parsed.data;
}
