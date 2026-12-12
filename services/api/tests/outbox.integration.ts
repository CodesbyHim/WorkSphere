import { createServer, createConnection, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { seedFixtures } from "../prisma/fixtures.js";
import { localDatabase } from "../prisma/targets.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { outboxJobId, outboxJobName, outboxQueueName, type OutboxJobPayload } from "../src/outbox/contract.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const config = dispatcherEnvironment.parse({
  POSTGRES_PASSWORD: "unused-test-config",
  REDIS_PORT: process.env.TEST_REDIS_PORT ?? "invalid",
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD,
  OUTBOX_MAX_ATTEMPTS: "3",
});
const connection = { host: config.REDIS_HOST, port: config.REDIS_PORT, password: config.REDIS_PASSWORD };
const pool = new Pool({ connectionString: url.href, max: 6 });
const repository = createOutboxRepository(pool);
const queue = createOutboxQueue(config);
const bull = new Queue<OutboxJobPayload>(outboxQueueName, { connection });
const org = "00000000-013b-4000-8000-000000000001";
const project = "00000000-013b-4000-8000-000000000061";
const member = "00000000-013b-4000-8000-000000000021";
const signal = new AbortController().signal;
const log = vi.fn();
const tick = () => createDispatcher(config, repository, queue, log).tick(signal);
const jobs: OutboxJobPayload[] = [];
let held: PoolClient;

beforeAll(async () => {
  await seedFixtures(url.href);
  // Integration files run serially. Skip all existing fixtures without changing their state.
  held = await pool.connect();
  await held.query("BEGIN");
  await held.query("SELECT id FROM outbox_events FOR UPDATE");
});

afterEach(async () => {
  const ids = jobs.splice(0);
  await pool.query(`
    UPDATE outbox_events
    SET state = 'pending', lease_token = NULL, lease_until = NULL, next_attempt_at = 'infinity'
    WHERE id = ANY($1::uuid[]) AND state NOT IN ('failed','completed')
  `, [ids.map(({ eventId }) => eventId)]);
  for (const job of ids) await bull.remove(outboxJobId(job));
  log.mockClear();
});

afterAll(async () => {
  if (held) {
    await held.query("ROLLBACK");
    held.release();
  }
  await Promise.all([pool.end(), queue.close(), bull.close()]);
});

async function fixture(kind = "task.updated", version = 1, payload?: object) {
  const activity = await pool.query<{ id: string }>(`
    INSERT INTO activity (organization_id, project_id, actor_kind, kind)
    VALUES ($1, $2, 'system', $3) RETURNING id
  `, [org, project, kind]);
  const activityId = activity.rows[0].id;
  const event = await pool.query<{ id: string }>(`
    INSERT INTO outbox_events (organization_id, activity_id, kind, payload_version, payload)
    VALUES ($1, $2, $3, $4, $5) RETURNING id
  `, [org, activityId, kind, version, payload ?? { activityId, projectId: project }]);
  const job: OutboxJobPayload = { organizationId: org, eventId: event.rows[0].id, version: 1 };
  jobs.push(job);
  return job;
}

async function row({ eventId }: OutboxJobPayload) {
  const result = await pool.query(`
    SELECT state, attempts, error_code, completed_at, lease_token, lease_until,
           next_attempt_at > clock_timestamp() AS scheduled
    FROM outbox_events WHERE id = $1
  `, [eventId]);
  return result.rows[0];
}

async function due({ eventId }: OutboxJobPayload) {
  await pool.query("UPDATE outbox_events SET next_attempt_at = created_at WHERE id = $1", [eventId]);
}

async function expire({ eventId }: OutboxJobPayload) {
  await pool.query(`
    UPDATE outbox_events SET lease_until = created_at + interval '1 millisecond' WHERE id = $1
  `, [eventId]);
  await sleep(5);
}

it("claims only due work in bounded, disjoint batches and recovers an abandoned lease", async () => {
  const ready = await Promise.all([fixture(), fixture(), fixture()]);
  const future = await fixture();
  await pool.query("UPDATE outbox_events SET next_attempt_at = 'infinity' WHERE id = $1", [future.eventId]);
  const batches = await Promise.all([repository.claim(2, 30_000), repository.claim(2, 30_000)]);
  expect(batches.map(batch => batch.length).sort()).toEqual([1, 2]);
  const claims = batches.flat();
  expect(claims.map(event => event.id).sort()).toEqual(ready.map(job => job.eventId).sort());
  expect(new Set(claims.map(event => event.leaseToken)).size).toBe(3);
  expect(await repository.claim(5, 30_000)).toEqual([]);
  const old = claims.find(event => event.id === ready[0].eventId)!;
  expect(await row(ready[0])).toMatchObject({ state: "leased", attempts: 0, lease_token: old.leaseToken });
  await expire(ready[0]);
  expect(await repository.finish(old, { state: "dispatched", delayMs: 0 })).toBe(false);
  const [recovered] = await repository.claim(2, 30_000);
  expect(recovered).toMatchObject({ id: old.id, attempts: 0 });
  expect(recovered.leaseToken).not.toBe(old.leaseToken);
  expect(await repository.reserveDelivery(old, 3)).toBe(false);
  expect(await repository.finish(old, { state: "failed", code: "QUEUE_UNAVAILABLE" })).toBe(false);
});

it("fences finalization after the lease expires while waiting for a PostgreSQL row lock", async () => {
  const job = await fixture();
  const [claim] = await repository.claim(1, 250);
  const blocker = await pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM outbox_events WHERE id = $1 FOR UPDATE", [job.eventId]);
    const [finalized] = await Promise.all([
      repository.finish(claim, { state: "dispatched", delayMs: 0 }),
      sleep(300).then(() => blocker.query("COMMIT")),
    ]);
    expect(finalized).toBe(false);
    expect(await row(job)).toMatchObject({ state: "leased", lease_token: claim.leaseToken });
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
});

it.each(["completed", "failed"])("preserves a durable %s outcome against late dispatch results", async (state) => {
  const job = await fixture();
  const [claim] = await repository.claim(1, 30_000);
  await pool.query(`
    UPDATE outbox_events SET state = $2, lease_until = NULL, lease_token = NULL, completed_at = clock_timestamp()
    WHERE id = $1
  `, [job.eventId, state]);
  expect(await repository.finish(claim, { state: "dispatched", delayMs: 0 })).toBe(false);
  expect(await repository.finish(claim, { state: "failed", code: "QUEUE_UNAVAILABLE" })).toBe(false);
  expect(await row(job)).toMatchObject({ state, error_code: null });
});

it("dispatches the supported events and leaves notification data alone", async () => {
  const creation = await fixture("task.created");
  const update = await fixture();
  const revoked = await fixture("task.assignment_revoked", 1, { taskId: project, version: 2 });
  const seeded = await fixture("task.created", 1, { taskId: project });
  await pool.query(`
    INSERT INTO notification_targets (organization_id, source_event_id, recipient_id)
    VALUES ($1, $2, $3)
  `, [org, update.eventId, member]);
  await tick();
  for (const job of [creation, update, revoked, seeded]) {
    const queued = await bull.getJob(outboxJobId(job));
    expect(queued).toMatchObject({ data: job, name: outboxJobName });
    expect(await queued?.getState()).toBe("waiting");
    expect(await row(job)).toMatchObject({
      state: "dispatched", attempts: 1, scheduled: true, lease_token: null, completed_at: null,
    });
  }
  const targets = await pool.query("SELECT state, processed_at FROM notification_targets WHERE source_event_id = $1", [update.eventId]);
  expect(targets.rows).toEqual([{ state: "pending", processed_at: null }]);
  const notifications = await pool.query("SELECT id FROM notifications WHERE source_event_id = $1", [update.eventId]);
  expect(notifications.rowCount).toBe(0);
});

it("records invalid event contracts without queueing them", async () => {
  const unsupported = await fixture("task.updated", 2);
  const malformed = await fixture("task.updated", 1, { text: "synthetic private content" });
  await tick();
  expect(await row(unsupported)).toMatchObject({ state: "failed", error_code: "EVENT_CONTRACT_UNSUPPORTED", attempts: 0 });
  expect(await row(malformed)).toMatchObject({ state: "failed", error_code: "EVENT_PAYLOAD_INVALID", attempts: 0 });
  for (const job of [unsupported, malformed]) expect(await bull.getJob(outboxJobId(job))).toBeUndefined();
});

it("recovers a crash after claim before enqueue", async () => {
  const job = await fixture();
  await repository.claim(1, 30_000);
  await expire(job);
  await tick();
  expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 1 });
  expect(await bull.getJobState(outboxJobId(job))).toBe("waiting");
});

it("recovers a crash after enqueue and avoids duplicates through the stable job ID", async () => {
  const job = await fixture();
  const [claim] = await repository.claim(1, 30_000);
  expect(await repository.reserveDelivery(claim, 3)).toBe(true);
  await queue.deliver(job, "missing");
  await queue.deliver(job, "missing");
  await expire(job);
  await tick();
  expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 1 });
  expect((await bull.getWaiting()).filter(item => item.id === outboxJobId(job))).toHaveLength(1);
});

it("continues polling after a transient finalization failure and recovers the durable lease", async () => {
  const affected = await fixture();
  const stop = new AbortController();
  const finish = vi.fn(repository.finish).mockRejectedValueOnce(new Error("Synthetic database client failure"));
  const dispatcher = createDispatcher({ ...config, OUTBOX_POLL_MS: 100 }, { ...repository, finish }, queue, log);
  const polling = dispatcher.run(stop.signal);
  try {
    await expect.poll(() => log.mock.calls).toEqual([["OUTBOX_POLL_FAILED"]]);
    expect(await row(affected)).toMatchObject({ state: "leased", attempts: 1 });
    expect(await bull.getJobState(outboxJobId(affected))).toBe("waiting");
    const later = await fixture();
    await expect.poll(async () => (await row(later)).state).toBe("dispatched");
    await expire(affected);
    await expect.poll(async () => await row(affected)).toMatchObject({ state: "dispatched", attempts: 1 });
    expect((await bull.getWaiting()).filter(job => job.id === outboxJobId(affected))).toHaveLength(1);
  } finally { stop.abort(); await polling; }
});

it("repairs a missing Redis job with concurrent reconcilers", async () => {
  const job = await fixture();
  await tick();
  await bull.remove(outboxJobId(job));
  await due(job);
  await Promise.all([tick(), createDispatcher(config, repository, queue, log).tick(signal)]);
  expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 2 });
  expect(await bull.getJobState(outboxJobId(job))).toBe("waiting");
});

it("stops redelivery after the durable attempt budget is spent", async () => {
  const job = await fixture();
  const dispatcher = createDispatcher({ ...config, OUTBOX_MAX_ATTEMPTS: 2 }, repository, queue, log);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await dispatcher.tick(signal);
    expect(await row(job)).toMatchObject({ state: "dispatched", attempts: attempt });
    await bull.remove(outboxJobId(job));
    await due(job);
  }
  await dispatcher.tick(signal);
  expect(await row(job)).toMatchObject({
    state: "failed", attempts: 2, error_code: "DISPATCH_ATTEMPTS_EXHAUSTED",
  });
  expect(await bull.getJob(outboxJobId(job))).toBeUndefined();
});

it("flags a mismatched retained payload without replacing its job", async () => {
  const job = await fixture();
  const id = outboxJobId(job);
  await bull.add(outboxJobName, { ...job, eventId: project }, { jobId: id });
  await tick();
  expect(await row(job)).toMatchObject({ state: "failed", attempts: 0, error_code: "QUEUE_JOB_INVALID" });
  expect(await bull.getJob(id)).toMatchObject({ data: { ...job, eventId: project } });
});

it("preserves an ambiguously accepted last attempt and recognizes it during recovery", async () => {
  const job = await fixture();
  const singleAttempt = { ...config, OUTBOX_MAX_ATTEMPTS: 1 };
  const ambiguous = createDispatcher(singleAttempt, repository, {
    ...queue,
    async deliver(payload, state) {
      await queue.deliver(payload, state);
      throw new Error("synthetic lost reply");
    },
  }, log);
  await ambiguous.tick(signal);
  expect(await row(job)).toMatchObject({ state: "pending", attempts: 1, scheduled: true });
  await due(job);
  await createDispatcher(singleAttempt, repository, queue, log).tick(signal);
  expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 1 });
  expect(log.mock.calls).toEqual([["QUEUE_DELIVERY_UNCONFIRMED", job.eventId]]);
});

it.each(["completed", "failed"] as const)("requeues a retained %s BullMQ job with the same identity", async (state) => {
  const job = await fixture();
  await tick();
  const worker = new Worker(outboxQueueName, async () => {
    if (state === "failed") throw new Error("synthetic consumer failure");
  }, { connection });
  try {
    await expect.poll(() => bull.getJobState(outboxJobId(job))).toBe(state);
  } finally {
    await worker.close();
  }
  await due(job);
  await tick();
  expect(await bull.getJobState(outboxJobId(job))).toBe("waiting");
  expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 2, completed_at: null });
});

it("leaves active, delayed and waiting jobs alone even at the attempt limit", async () => {
  const active = await fixture();
  await tick();
  const release = Promise.withResolvers<void>();
  const worker = new Worker(outboxQueueName, () => release.promise, { connection });
  try {
    await expect.poll(() => bull.getJobState(outboxJobId(active))).toBe("active");
    await expect(queue.deliver(active, "completed")).rejects.toThrow();
    const delayed = await fixture();
    const waiting = await fixture();
    await bull.add(outboxJobName, delayed, { jobId: outboxJobId(delayed), delay: 60_000 });
    await bull.add(outboxJobName, waiting, { jobId: outboxJobId(waiting) });
    for (const job of [active, delayed, waiting]) {
      await pool.query("UPDATE outbox_events SET attempts = $2 WHERE id = $1", [job.eventId, config.OUTBOX_MAX_ATTEMPTS]);
      await due(job);
    }
    for (let i = 0; i < 2; i++) {
      await tick();
      for (const [job, state] of [[active, "active"], [delayed, "delayed"], [waiting, "waiting"]] as const) {
        expect(await bull.getJobState(outboxJobId(job))).toBe(state);
        expect(await row(job)).toMatchObject({ state: "dispatched", attempts: 3, error_code: null });
        await due(job);
      }
    }
  } finally {
    const closing = worker.close();
    release.resolve();
    await closing;
  }
});

it("backs off on a real Redis disconnect, recovers, and bounds retry exhaustion", async () => {
  let connected = true;
  const sockets = new Set<Socket>();
  const proxy = createServer(client => {
    if (!connected) { client.destroy(); return; }
    const upstream = createConnection(connection.port, connection.host);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy address.");
  const proxiedQueue = createOutboxQueue({ ...config, REDIS_PORT: address.port });
  let cutOnDelivery = true;
  const dispatcher = createDispatcher(config, repository, {
    ...proxiedQueue,
    async deliver(payload, state) {
      if (cutOnDelivery) {
        connected = false;
        for (const socket of sockets) socket.destroy();
      }
      await proxiedQueue.deliver(payload, state);
    },
  }, log);
  try {
    const recoverable = await fixture();
    await dispatcher.tick(signal);
    expect(await row(recoverable)).toMatchObject({ state: "pending", attempts: 1, scheduled: true });
    expect(await bull.getJob(outboxJobId(recoverable))).toBeUndefined();
    await dispatcher.tick(signal);
    expect(await row(recoverable)).toMatchObject({ state: "pending", attempts: 1 });
    cutOnDelivery = false;
    connected = true;
    await due(recoverable);
    await dispatcher.tick(signal);
    expect(await row(recoverable)).toMatchObject({ state: "dispatched", attempts: 2 });
    expect(await bull.getJobState(outboxJobId(recoverable))).toBe("waiting");

    connected = false;
    for (const socket of sockets) socket.destroy();
    const exhausted = await fixture();
    for (let i = 0; i < 3; i++) {
      await due(exhausted);
      await dispatcher.tick(signal);
    }
    expect(await row(exhausted)).toMatchObject({ state: "failed", attempts: 3, error_code: "QUEUE_UNAVAILABLE" });
    expect((await row(exhausted)).completed_at).toBeInstanceOf(Date);
    connected = true;
    await dispatcher.tick(signal);
    expect(await bull.getJob(outboxJobId(exhausted))).toBeUndefined();
  } finally {
    await proxiedQueue.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});
