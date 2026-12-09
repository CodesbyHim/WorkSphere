import { expect, it, vi } from "vitest";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { eventContractError, outboxJobId, outboxJobPayload } from "../src/outbox/contract.js";
import { createDispatcher, retryDelay } from "../src/outbox/dispatcher.js";
import type { ClaimedEvent } from "../src/outbox/repository.js";

const organizationId = "00000000-013b-4000-8000-000000000001";
const eventId = "00000000-013b-4000-8000-000000000002";
const activityId = "00000000-013b-4000-8000-000000000003";
const config = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "test", REDIS_PASSWORD: "test" });

it("validates the minimal payload and uses a stable tenant and event ID", () => {
  const payload = outboxJobPayload.parse({ organizationId, eventId, version: 1 });
  expect(outboxJobId(payload)).toBe(`outbox-${organizationId}-${eventId}`);
  expect(outboxJobId({ ...payload, organizationId: activityId })).not.toBe(outboxJobId(payload));
  expect(outboxJobPayload.safeParse({ ...payload, title: "sensitive" }).success).toBe(false);
  expect(outboxJobPayload.safeParse({ ...payload, eventId: "invalid" }).success).toBe(false);
  expect(outboxJobPayload.safeParse({
    ...payload, eventId: "00000000-013b-0000-0000-000000000012",
  }).success).toBe(true);
  expect(outboxJobPayload.safeParse({ ...payload, version: 2 }).success).toBe(false);
});

it("recognizes all producer contracts and both historical creation payloads", () => {
  const event = { activityId, payloadVersion: 1 };
  const taskPayload = { activityId, projectId: organizationId };
  expect(eventContractError({ ...event, kind: "task.created", payload: taskPayload })).toBeUndefined();
  expect(eventContractError({ ...event, kind: "task.created", payload: { taskId: eventId } })).toBeUndefined();
  expect(eventContractError({ ...event, kind: "task.updated", payload: taskPayload })).toBeUndefined();
  expect(eventContractError({ ...event, kind: "task.assignment_revoked",
    payload: { taskId: eventId, version: 2 } })).toBeUndefined();
  expect(eventContractError({ ...event, kind: "toString", payload: {} })).toBe("EVENT_CONTRACT_UNSUPPORTED");
  expect(eventContractError({ ...event, kind: "task.updated", payload: { ...taskPayload, activityId: eventId } }))
    .toBe("EVENT_PAYLOAD_INVALID");
});

it("bounds dispatcher settings and jitter without requiring HTTP credentials", () => {
  expect(config).toMatchObject({ OUTBOX_LEASE_MS: 30_000, OUTBOX_MAX_ATTEMPTS: 8, OUTBOX_BATCH_SIZE: 5 });
  expect(dispatcherEnvironment.safeParse({ ...config, OUTBOX_LEASE_MS: "0" }).success).toBe(false);
  expect(retryDelay(1, () => 0)).toBe(500);
  expect(retryDelay(2, () => 0.5)).toBe(1_500);
  expect(retryDelay(20, () => 0.5)).toBe(45_000);
});

it("stops new work on shutdown and allows the in-flight result to finalize", async () => {
  const event: ClaimedEvent = {
    id: eventId, organizationId, activityId, leaseToken: activityId, kind: "task.updated",
    attempts: 0, payloadVersion: 1, payload: { activityId, projectId: organizationId },
  };
  const entered = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const repo = { claim: vi.fn(async () => [event, { ...event, id: activityId }]),
    reserveDelivery: vi.fn(async () => true), finish: vi.fn(async () => true) };
  const queue = { inspect: vi.fn(async () => "missing" as const), deliver: vi.fn(() => {
    entered.resolve();
    return delivered.promise;
  }), close: vi.fn(async () => {}) };
  const stop = new AbortController();
  const running = createDispatcher(config, repo, queue, vi.fn()).run(stop.signal);
  await entered.promise;
  stop.abort();
  delivered.resolve();
  await running;
  expect(repo.claim).toHaveBeenCalledTimes(1);
  expect(queue.deliver).toHaveBeenCalledTimes(1);
  expect(repo.finish).toHaveBeenCalledExactlyOnceWith(event, { state: "dispatched", delayMs: 60_000 });
});
