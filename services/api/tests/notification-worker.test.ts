import { UnrecoverableError } from "bullmq";
import { expect, it, vi } from "vitest";
import { notificationWorkerEnvironment } from "../src/outbox/config.js";
import { outboxJobId, outboxJobName } from "../src/outbox/contract.js";
import { createNotificationProcessor } from "../src/outbox/notification-worker.js";

const data = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  eventId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  version: 1 as const,
};
const job = { data, id: outboxJobId(data), name: outboxJobName };

it.each([
  { name: "other" }, { id: undefined }, { id: "other" },
  { data: { ...data, version: 2 } }, { data: { ...data, content: "synthetic" } },
  { data: { ...data, organizationId: "foreign" } },
  { data: { ...data, eventId: data.eventId.toUpperCase() }, id: outboxJobId({ ...data, eventId: data.eventId.toUpperCase() }) },
])("rejects invalid job envelopes before touching PostgreSQL", async changes => {
  const process = vi.fn();
  const log = vi.fn();
  await expect(createNotificationProcessor({ process }, log)({ ...job, ...changes }))
    .rejects.toThrow(UnrecoverableError);
  expect(process).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([["QUEUE_JOB_INVALID"]]);
});

it("reports a retryable database failure using a sanitized code", async () => {
  const process = vi.fn().mockRejectedValue(new Error("synthetic private database details"));
  const log = vi.fn();
  const failure = await createNotificationProcessor({ process }, log)(job).catch(error => error);
  expect(failure).toEqual(new Error("NOTIFICATION_PROCESSING_FAILED"));
  expect(failure).not.toBeInstanceOf(UnrecoverableError);
  expect(log.mock.calls).toEqual([["NOTIFICATION_PROCESSING_FAILED", data.eventId]]);
});

it.each(["completed", "already_completed", "already_failed"] as const)("acknowledges %s durable outcomes", async outcome => {
  const process = vi.fn().mockResolvedValue(outcome);
  const log = vi.fn();
  await expect(createNotificationProcessor({ process }, log)(job)).resolves.toBeUndefined();
  expect(process).toHaveBeenCalledWith(data);
  expect(log).toHaveBeenCalledWith(`NOTIFICATION_EVENT_${outcome === "completed" ? "COMPLETED" : outcome === "already_completed" ? "ALREADY_COMPLETED" : "ALREADY_FAILED"}`, data.eventId);
});

it.each(["missing", "EVENT_CONTRACT_UNSUPPORTED", "EVENT_PAYLOAD_INVALID", "EVENT_SCOPE_INVALID",
  "TARGET_OUTCOME_INCONSISTENT"] as const)("fails delivery for %s without an immediate retry", async outcome => {
  const process = vi.fn().mockResolvedValue(outcome);
  await expect(createNotificationProcessor({ process }, vi.fn())(job)).rejects.toThrow(UnrecoverableError);
});

it("bounds configuration and defaults to two concurrent jobs", () => {
  const credentials = { POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture" };
  expect(notificationWorkerEnvironment.parse(credentials).NOTIFICATION_WORKER_CONCURRENCY).toBe(2);
  for (const value of ["0", "9", "1.5", "1e0"]) {
    expect(notificationWorkerEnvironment.safeParse({ ...credentials, NOTIFICATION_WORKER_CONCURRENCY: value }).success)
      .toBe(false);
  }
});
