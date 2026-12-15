import { z } from "zod";

export const outboxQueueName = "worksphere-outbox";
export const emailQueueName = "worksphere-email";
export const webhookQueueName = "worksphere-webhook";
export const attachmentQueueName = "worksphere-attachment-cleanup";
export const outboxJobName = "dispatch-event";

export const outboxJobPayload = z.strictObject({
  organizationId: z.guid(),
  eventId: z.guid(),
  version: z.literal(1),
});
export type OutboxJobPayload = z.infer<typeof outboxJobPayload>;

export function outboxJobId({ organizationId, eventId }: OutboxJobPayload): string {
  return "outbox-" + organizationId + "-" + eventId;
}

export function parseOutboxJob(job: { name: string; id?: string; data: unknown }): OutboxJobPayload | undefined {
  const parsed = outboxJobPayload.safeParse(job.data);
  if (!parsed.success || job.name !== outboxJobName || job.id !== outboxJobId(parsed.data) ||
      job.id !== job.id.toLowerCase()) return;
  return parsed.data;
}

const taskEvent = z.strictObject({ activityId: z.guid(), projectId: z.guid() });
// The seeded task.created event predates the activity/project payload.
const seededCreation = z.strictObject({ taskId: z.guid() });
const assignmentRevoked = z.strictObject({ taskId: z.guid(), version: z.number().int().positive() });
const reminder = z.strictObject({ occurrenceId: z.guid(), projectId: z.guid(), taskId: z.guid() });
const commentCreated = z.strictObject({ commentId: z.guid(), projectId: z.guid(), taskId: z.guid(), authorMemberId: z.guid() });
const schemas = {
  "email.delivery_requested": z.strictObject({ deliveryId: z.guid() }),
  "email.provider_event_received": z.strictObject({ eventId: z.guid(), eventType: z.enum(["email.delivered", "email.bounced"]) }),
  "attachment.delete_requested": z.strictObject({ attachmentId: z.guid() }),
  "task.created": z.union([taskEvent, seededCreation]),
  "task.updated": taskEvent,
  "task.assignment_revoked": assignmentRevoked,
  "task.due_today": reminder,
  "task.overdue": reminder,
  "task_comment.created": commentCreated,
};

export function eventContractError(event: {
  kind: string;
  payloadVersion: number;
  payload: unknown;
  activityId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  acceptedVersion?: number | null;
  reminderOccurrenceId?: string | null;
  commentId?: string | null;
  emailDeliveryId?: string | null;
  emailWebhookEventId?: string | null;
  attachmentId?: string | null;
}): "EVENT_CONTRACT_UNSUPPORTED" | "EVENT_PAYLOAD_INVALID" | undefined {
  if (event.payloadVersion !== 1 || !Object.hasOwn(schemas, event.kind)) {
    return "EVENT_CONTRACT_UNSUPPORTED";
  }
  const result = schemas[event.kind as keyof typeof schemas].safeParse(event.payload);
  if (!result.success ||
      ("activityId" in result.data && result.data.activityId !== event.activityId) ||
      ("occurrenceId" in result.data && result.data.occurrenceId !== event.reminderOccurrenceId) ||
      ("commentId" in result.data && result.data.commentId !== event.commentId) ||
      ("deliveryId" in result.data && result.data.deliveryId !== event.emailDeliveryId) ||
      ("eventId" in result.data && result.data.eventId !== event.emailWebhookEventId) ||
      ("attachmentId" in result.data && result.data.attachmentId !== event.attachmentId) ||
      ("projectId" in result.data && event.projectId !== undefined && result.data.projectId !== event.projectId) ||
      ("taskId" in result.data && event.taskId !== undefined && result.data.taskId !== event.taskId) ||
      ("version" in result.data && event.acceptedVersion !== undefined && result.data.version !== event.acceptedVersion)) {
    return "EVENT_PAYLOAD_INVALID";
  }
}
