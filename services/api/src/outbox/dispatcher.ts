import { setTimeout as sleep } from "node:timers/promises";
import type { DispatcherEnvironment } from "./config.js";
import { eventContractError, identityOutboxJobPayload, outboxJobPayload } from "./contract.js";
import type { OutboxQueue, QueueStatus } from "./queue.js";
import type { ClaimedEvent, FailureCode, OutboxRepository } from "./repository.js";

export function retryDelay(attempt: number, random = Math.random): number {
  const ceiling = Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(ceiling * (0.5 + random() / 2));
}

export function createDispatcher(
  config: DispatcherEnvironment,
  repository: OutboxRepository,
  queue: OutboxQueue,
  log: (code: string, eventId?: string) => void,
  emailQueue?: OutboxQueue,
  webhookQueue?: OutboxQueue,
  attachmentQueue?: OutboxQueue,
) {
  const maxAttempts = config.OUTBOX_MAX_ATTEMPTS;
  const reconcileMs = config.OUTBOX_RECONCILE_MS;

  async function dispatch(event: ClaimedEvent) {
    async function fail(code: FailureCode, charge = false) {
      if (await repository.finish(event, { state: "failed", code, charge })) log(code, event.id);
    }

    const invalid = eventContractError(event);
    if (invalid) return fail(invalid);
    const destination = ["email.delivery_requested", "identity.email_intake", "identity.email_delivery"].includes(event.kind) ? emailQueue :
      ["email.provider_event_received", "identity.email_webhook"].includes(event.kind) ? webhookQueue :
      event.kind === "attachment.delete_requested" ? attachmentQueue : queue;
    if (!destination) return fail("EVENT_CONTRACT_UNSUPPORTED");
    const parsed = event.scope === "identity"
      ? identityOutboxJobPayload.safeParse({ scope: event.scope, kind: event.kind, eventId: event.id, version: 2 })
      : outboxJobPayload.safeParse({ organizationId: event.organizationId, eventId: event.id, version: 1 });
    if (!parsed.success) return fail("EVENT_CONTRACT_UNSUPPORTED");
    const payload = parsed.data;
    let status: QueueStatus;
    try {
      status = await destination.inspect(payload);
    } catch {
      const charge = event.attempts < maxAttempts;
      if (event.attempts + Number(charge) >= maxAttempts) return fail("QUEUE_UNAVAILABLE", charge);
      await repository.finish(event, {
        state: "pending", delayMs: retryDelay(event.attempts + 1), charge,
      });
      log("QUEUE_UNAVAILABLE", event.id);
      return;
    }

    if (status === "invalid") return fail("QUEUE_JOB_INVALID");
    if (status === "completed" && (event.recoveryCount ?? 0) > 0) return fail("QUEUE_JOB_INVALID");
    if (status === "healthy") {
      await repository.finish(event, { state: "dispatched", delayMs: reconcileMs });
      return;
    }
    if (event.attempts >= maxAttempts) return fail("DISPATCH_ATTEMPTS_EXHAUSTED");
    if (!await repository.reserveDelivery(event, maxAttempts)) return;
    try {
      await destination.deliver(payload, status);
    } catch {
      // The queue may have accepted the write. Even at the attempt limit,
      // let the next lease observe the stable ID before deciding the outcome.
      await repository.finish(event, { state: "pending", delayMs: retryDelay(event.attempts + 1) });
      log("QUEUE_DELIVERY_UNCONFIRMED", event.id);
      return;
    }

    await repository.finish(event, {
      state: "dispatched", delayMs: Math.max(reconcileMs, retryDelay(event.attempts + 1)),
    });
  }

  async function tick(signal: AbortSignal) {
    if (signal.aborted) return;
    const events = await repository.claim(config.OUTBOX_BATCH_SIZE, config.OUTBOX_LEASE_MS);
    for (const event of events) {
      // Any unstarted lease is recovered after its deadline.
      if (signal.aborted) break;
      await dispatch(event);
    }
  }

  return {
    tick,
    async run(signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          await tick(signal);
        } catch {
          log("OUTBOX_POLL_FAILED");
        }
        await sleep(config.OUTBOX_POLL_MS, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    },
  };
}
