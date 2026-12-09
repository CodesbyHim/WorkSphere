import { z } from "zod";

export const outboxQueueName = "worksphere-outbox";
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

const taskEvent = z.strictObject({ activityId: z.guid(), projectId: z.guid() });
// The seeded task.created event predates the activity/project payload.
const seededCreation = z.strictObject({ taskId: z.guid() });
const assignmentRevoked = z.strictObject({ taskId: z.guid(), version: z.number().int().positive() });
const schemas = {
  "task.created": z.union([taskEvent, seededCreation]),
  "task.updated": taskEvent,
  "task.assignment_revoked": assignmentRevoked,
};

export function eventContractError(event: {
  kind: string;
  payloadVersion: number;
  payload: unknown;
  activityId: string;
}): "EVENT_CONTRACT_UNSUPPORTED" | "EVENT_PAYLOAD_INVALID" | undefined {
  if (event.payloadVersion !== 1 || !Object.hasOwn(schemas, event.kind)) {
    return "EVENT_CONTRACT_UNSUPPORTED";
  }
  const result = schemas[event.kind as keyof typeof schemas].safeParse(event.payload);
  if (!result.success || ("activityId" in result.data && result.data.activityId !== event.activityId)) {
    return "EVENT_PAYLOAD_INVALID";
  }
}
