import type { Prisma } from "../generated/prisma/client.js";

type OutboxWrite = Pick<Prisma.OutboxEventUncheckedCreateInput,
  "organizationId" | "activityId" | "emailDeliveryId" | "kind" | "payloadVersion" | "payload">;

export function insertOutboxEvent(tx: Prisma.TransactionClient, data: OutboxWrite) {
  return tx.outboxEvent.create({ data });
}

export function insertNotificationTarget(tx: Prisma.TransactionClient, data: {
  organizationId: string;
  sourceEventId: string;
  recipientId: string;
}) {
  return tx.notificationTarget.create({ data });
}
