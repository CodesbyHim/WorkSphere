import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { dispatcherEnvironment, notificationWorkerEnvironment } from "../src/outbox/config.js";
import { outboxJobId, outboxJobName, outboxQueueName, type OutboxJobPayload } from "../src/outbox/contract.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { createNotificationRepository } from "../src/outbox/notification-repository.js";
import { publishNotificationInvalidations } from "../src/outbox/notification-invalidation.js";
import { createNotificationProcessor, createNotificationWorker } from "../src/outbox/notification-worker.js";
import { createOutboxQueue, type OutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { createWorkflowService } from "../src/workflows/service.js";
import { createReminderScheduler } from "../src/reminders/scheduler.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 4 }) });
const pool = new Pool({ connectionString: url.href, max: 6 });
const env = {
  POSTGRES_PASSWORD: "unused", REDIS_PORT: process.env.TEST_REDIS_PORT ?? "invalid",
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD, OUTBOX_MAX_ATTEMPTS: "2",
};
const config = dispatcherEnvironment.parse(env);
const workerConfig = notificationWorkerEnvironment.parse(env);
const connection = { host: config.REDIS_HOST, port: config.REDIS_PORT, password: config.REDIS_PASSWORD };
const bull = new Queue(outboxQueueName, { connection });
const queue = createOutboxQueue(config);
const outbox = createOutboxRepository(pool);
const notifications = createNotificationRepository(pool);
const reminderConfig = {
  REMINDER_POLL_MS: 300_000, REMINDER_BATCH_SIZE: 50,
  REMINDER_ORGANIZATION_BATCH_SIZE: 50, REMINDER_CATCHUP_MS: 86_400_000,
};
const reminderTime = () => new Date("2035-01-15T09:00:00Z");
const reminderNotifications = createNotificationRepository(pool, reminderTime);
const projects = createProjectService(db);
const work = createWorkService(db);
const workflow = createWorkflowService(db);
const organizations = createOrganizationService(db);
const log = vi.fn();
const orgs: string[] = [];
let held: PoolClient;

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  held = await pool.connect();
  await held.query("BEGIN");
  // Leave prior integration fixtures untouched and invisible to the dispatcher.
  await held.query("SELECT id FROM outbox_events FOR UPDATE");
});

afterEach(async () => {
  const ids = orgs.splice(0);
  const events = await db.outboxEvent.findMany({ where: { organizationId: { in: ids } } });
  await pool.query(`
    UPDATE outbox_events SET state = 'pending', lease_token = NULL, lease_until = NULL,
      next_attempt_at = 'infinity'
    WHERE organization_id = ANY($1::uuid[]) AND state NOT IN ('completed', 'failed')
  `, [ids]);
  for (const { organizationId, id: eventId } of events) {
    if (!organizationId) throw new Error("Expected tenant notification work.");
    await bull.remove(outboxJobId({ organizationId, eventId, version: 1 }));
  }
  await pool.query("UPDATE organizations SET archived_at = clock_timestamp() WHERE id = ANY($1::uuid[]) AND archived_at IS NULL", [ids]);
});

afterAll(async () => {
  if (held) {
    await held.query("ROLLBACK");
    held.release();
  }
  await Promise.all([pool.end(), db.$disconnect(), bull.close(), queue.close()]);
});

const tick = (producer: OutboxQueue = queue) =>
  createDispatcher(config, outbox, producer, log).tick(new AbortController().signal);
const durable = ({ eventId }: OutboxJobPayload) => db.outboxEvent.findUniqueOrThrow({ where: { id: eventId } });
const effects = ({ eventId }: OutboxJobPayload) => db.notification.findMany({ where: { sourceEventId: eventId } });
const targets = ({ eventId }: OutboxJobPayload) => db.notificationTarget.findMany({ where: { sourceEventId: eventId } });
const state = (job: OutboxJobPayload) => bull.getJobState(outboxJobId(job));
const waitForState = (job: OutboxJobPayload, expected: string) =>
  expect.poll(() => state(job), { timeout: 5_000 }).toBe(expected);
const enqueue = (job: OutboxJobPayload) => bull.add(outboxJobName, job, { jobId: outboxJobId(job), attempts: 1 });
const due = ({ eventId }: OutboxJobPayload) =>
  pool.query("UPDATE outbox_events SET next_attempt_at = created_at WHERE id = $1", [eventId]);

async function setup(id?: string) {
  const organization = await db.organization.create({ data: { id, name: "Worker fixture", slug: randomUUID() } });
  const org = organization.id;
  orgs.push(org);
  async function member(role: "owner" | "member") {
    const user = await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Fixture", passwordHash: "!" } });
    return db.membership.create({ data: { organizationId: org, userId: user.id, role } });
  }
  const owner = await member("owner");
  const recipient = await member("member");
  const project = await projects.createProject(owner.userId, org, "WORKER", "Worker project", "worker-test");
  await projects.grant(owner.userId, org, project.id, recipient.id, "worker-test");
  const rule = await workflow.create(owner.userId, org, project.id, "TODO", "IN_REVIEW", true, "worker-test");
  const task = await work.createTask(owner.userId, org, project.id, {
    title: "Synthetic task", description: "", status: "TODO", priority: "MEDIUM", dueOn: null,
    milestoneId: null, assigneeId: recipient.id, parentId: null,
  });
  const creation = await db.outboxEvent.findFirstOrThrow({ where: { organizationId: org, kind: "task.created" } });
  await pool.query("UPDATE outbox_events SET next_attempt_at = 'infinity' WHERE id = $1", [creation.id]);
  await work.updateTask(owner.userId, org, project.id, task.id, 1, { status: "IN_REVIEW" });
  const update = await db.outboxEvent.findFirstOrThrow({ where: { organizationId: org, kind: "task.updated" } });
  const job: OutboxJobPayload = { organizationId: org, eventId: update.id, version: 1 };
  return { org, owner, recipient, project, task, rule, job, creation, update };
}

async function tickThroughOrganization(scheduler: ReturnType<typeof createReminderScheduler>, org: string) {
  // The scheduler starts at the first active organization. Earlier suites can leave
  // enough fixtures to put this test's tenant on a later page.
  const { rows: [{ position }] } = await pool.query<{ position: number }>(`
    SELECT count(*)::int AS position FROM organizations WHERE archived_at IS NULL AND id <= $1
  `, [org]);
  let created = 0;
  for (let offset = 0; offset < position; offset += reminderConfig.REMINDER_ORGANIZATION_BATCH_SIZE) {
    created += await scheduler.tick();
  }
  return created;
}

async function reminderSetup(kind: "task.due_today" | "task.overdue" = "task.due_today", orgId?: string) {
  const fixture = await setup(orgId);
  const dueOn = new Date(kind === "task.due_today" ? "2035-01-15" : "2035-01-14");
  await db.task.update({ where: { id: fixture.task.id }, data: { dueOn } });
  const scheduler = createReminderScheduler(pool, reminderConfig, reminderTime);
  expect(await tickThroughOrganization(scheduler, fixture.org)).toBe(1);
  const occurrence = await db.reminderOccurrence.findFirstOrThrow({ where: { taskId: fixture.task.id, kind } });
  expect(occurrence.scheduledAt).toEqual(reminderTime());
  const event = await db.outboxEvent.findFirstOrThrow({ where: { reminderOccurrenceId: occurrence.id } });
  return { ...fixture, occurrence, reminderJob: { organizationId: fixture.org, eventId: event.id, version: 1 as const } };
}

async function consume(run: () => Promise<void>, repository = notifications) {
  const worker = createNotificationWorker(workerConfig, repository, log);
  const running = worker.run();
  try {
    await worker.waitUntilReady();
    await run();
  } finally {
    await worker.close();
    await running;
  }
}

function beforeCommit(hook: (client: PoolClient) => Promise<unknown>, now?: () => Date) {
  return createNotificationRepository({
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      client.query = (async (sql: string, args: unknown[]) => {
        if (sql === "COMMIT") await hook(client);
        return query(sql, args);
      }) as PoolClient["query"];
      const release = client.release.bind(client);
      client.release = (error) => {
        client.query = query;
        release(error);
      };
      return client;
    },
  }, now);
}

it("recovers a missed due-today reminder after midnight and delivers exactly one notification", async () => {
  const fixture = await setup();
  await db.task.update({
    where: { id: fixture.task.id },
    data: { dueOn: new Date("2035-01-14") },
  });
  const missed = () => new Date("2035-01-14T08:59:59Z");
  const recovered = () => new Date("2035-01-15T08:59:59Z");
  const scheduler = createReminderScheduler(pool, reminderConfig, missed);
  expect(await tickThroughOrganization(scheduler, fixture.org)).toBe(0);
  const catchUp = createReminderScheduler(pool, reminderConfig, recovered);
  expect(await tickThroughOrganization(catchUp, fixture.org)).toBe(1);
  expect(await catchUp.tick()).toBe(0);

  const occurrence = await db.reminderOccurrence.findFirstOrThrow({
    where: { taskId: fixture.task.id, kind: "task.due_today" },
  });
  expect(occurrence.scheduledAt.toISOString()).toBe("2035-01-14T09:00:00.000Z");
  const event = await db.outboxEvent.findFirstOrThrow({
    where: { reminderOccurrenceId: occurrence.id },
  });
  const reminderJob: OutboxJobPayload = {
    organizationId: fixture.org,
    eventId: event.id,
    version: 1,
  };
  const repository = createNotificationRepository(pool, recovered);
  await consume(async () => {
    await tick();
    await waitForState(reminderJob, "completed");
  }, repository);
  expect(await durable(reminderJob)).toMatchObject({ state: "completed" });
  expect(await targets(reminderJob)).toMatchObject([
    { state: "created", recipientId: fixture.recipient.id },
  ]);
  expect(await effects(reminderJob)).toHaveLength(1);
  expect(await effects(reminderJob)).toMatchObject([
    { kind: "task.due_today", recipientId: fixture.recipient.id },
  ]);
  expect(await repository.process(reminderJob)).toBe("already_completed");
  expect(await effects(reminderJob)).toHaveLength(1);
});

it.each(["task.due_today", "task.overdue"] as const)("delivers %s through scheduler, dispatcher and worker exactly once", async kind => {
  const { reminderJob, recipient } = await reminderSetup(kind);
  await consume(async () => {
    await tick();
    await waitForState(reminderJob, "completed");
  }, reminderNotifications);
  expect(await durable(reminderJob)).toMatchObject({ state: "completed" });
  expect(await targets(reminderJob)).toMatchObject([{ state: "created", recipientId: recipient.id }]);
  const [notification] = await effects(reminderJob);
  expect(notification).toMatchObject({ kind, recipientId: recipient.id });
  const retained = await db.notification.update({ where: { id: notification.id },
    data: { readAt: notification.createdAt, dismissedAt: notification.createdAt } });
  expect(await reminderNotifications.process(reminderJob)).toBe("already_completed");
  expect(await effects(reminderJob)).toEqual([retained]);
});

it.each(["due date", "assignee", "completed", "archived", "membership", "project access"] as const)(
  "suppresses reminder after %s changes", async change => {
    const { reminderJob, owner, org, project, task, recipient, occurrence } = await reminderSetup();
    const nextDueOn = new Date(occurrence.dueOn);
    nextDueOn.setUTCDate(nextDueOn.getUTCDate() + 1);
    if (change === "due date") await db.task.update({ where: { id: task.id },
      data: { dueOn: nextDueOn } });
    if (change === "assignee") await db.task.update({ where: { id: task.id }, data: { assigneeId: owner.id } });
    if (change === "completed") await db.task.update({ where: { id: task.id },
      data: { status: "DONE", completedAt: new Date() } });
    if (change === "archived") await db.task.update({ where: { id: task.id }, data: { archivedAt: new Date() } });
    if (change === "membership") await organizations.remove(owner.userId, org, recipient.id,
      { role: "member", joinedAt: recipient.joinedAt.toISOString(), enabled: true }, "reminder-test");
    if (change === "project access") await projects.revoke(owner.userId, org, project.id, recipient.id, "reminder-test");
    expect(await reminderNotifications.process(reminderJob)).toBe("completed");
    expect(await targets(reminderJob)).toMatchObject([{ state: "suppressed", recipientId: recipient.id }]);
    expect(await effects(reminderJob)).toEqual([]);
  });

it("rolls back reminder effects on a failed commit and recovers on retry", async () => {
  const { reminderJob } = await reminderSetup();
  const failing = beforeCommit(async () => { throw new Error("synthetic commit failure"); }, reminderTime);
  await expect(failing.process(reminderJob)).rejects.toThrow("synthetic commit failure");
  expect(await effects(reminderJob)).toEqual([]);
  expect(await targets(reminderJob)).toMatchObject([{ state: "pending" }]);
  expect(await reminderNotifications.process(reminderJob)).toBe("completed");
  expect(await effects(reminderJob)).toHaveLength(1);
});

it("rejects a foreign reminder envelope without settling the original tenant", async () => {
  const { reminderJob } = await reminderSetup();
  expect(await reminderNotifications.process({ ...reminderJob, organizationId: randomUUID() })).toBe("missing");
  expect(await durable(reminderJob)).toMatchObject({ state: "pending" });
  expect(await targets(reminderJob)).toMatchObject([{ state: "pending" }]);
  expect(await effects(reminderJob)).toEqual([]);
});

it("recovers a reminder after Redis data loss and emits its hint only after commit", async () => {
  const { reminderJob, recipient, project, task } = await reminderSetup();
  await tick();
  expect(await state(reminderJob)).toBe("waiting");
  const redis = new Redis(connection);
  try { await redis.flushdb(); } finally { redis.disconnect(); }
  await due(reminderJob);
  await tick();
  expect(await state(reminderJob)).toBe("waiting");
  const hints: unknown[] = [];
  const transport = { publish: (value: unknown) => { hints.push(value); } };
  const checking = beforeCommit(async () => {
    await publishNotificationInvalidations(pool, transport, reminderJob);
    expect(hints).toEqual([]);
  }, reminderTime);
  expect(await checking.process(reminderJob)).toBe("completed");
  await publishNotificationInvalidations(pool, transport, reminderJob);
  expect(hints).toEqual([{ version: 1, type: "notifications.changed",
    organizationId: reminderJob.organizationId, recipientId: recipient.id,
    projectId: project.id, taskId: task.id }]);
  expect(await effects(reminderJob)).toHaveLength(1);
});

it("suppresses a reminder at the exact 24-hour delivery cutoff", async () => {
  const { reminderJob, recipient } = await reminderSetup();
  const expired = createNotificationRepository(pool, () => new Date("2035-01-16T09:00:00Z"));
  expect(await expired.process(reminderJob)).toBe("completed");
  expect(await targets(reminderJob)).toMatchObject([{ state: "suppressed", recipientId: recipient.id }]);
  expect(await effects(reminderJob)).toEqual([]);
});

it("schedules and delivers a reminder beyond the first organization page", async () => {
  const { rows } = await pool.query<{ id: string }>(`
    INSERT INTO organizations (id, name, slug)
    SELECT ('00000000-0000-4000-8000-' || right(gen_random_uuid()::text, 12))::uuid,
      'Reminder scan fixture', gen_random_uuid()::text
    FROM generate_series(1, $1::int)
    RETURNING id
  `, [reminderConfig.REMINDER_ORGANIZATION_BATCH_SIZE]);
  orgs.push(...rows.map(({ id }) => id));
  const fixtureId = `ffffffff-ffff-4fff-bfff-${randomUUID().slice(-12)}`;
  const { reminderJob, recipient } = await reminderSetup("task.due_today", fixtureId);
  expect(await reminderNotifications.process(reminderJob)).toBe("completed");
  expect(await effects(reminderJob)).toMatchObject([{ kind: "task.due_today", recipientId: recipient.id }]);
});

it("runs the pipeline before dispatcher finalization, then safely redelivers after queue loss", async () => {
  const { job, recipient, update, task } = await setup();
  expect(await db.activity.findUnique({ where: { id: update.activityId! } }))
    .toMatchObject({ taskId: task.id, kind: "task.updated", acceptedVersion: 2 });
  expect(await targets(job)).toMatchObject([{ recipientId: recipient.id, state: "pending", processedAt: null }]);
  expect(await effects(job)).toEqual([]);
  await consume(async () => {
    await tick({
      ...queue,
      async deliver(payload, status) {
        await queue.deliver(payload, status);
        await waitForState(job, "completed");
        expect(await durable(job)).toMatchObject({ state: "completed", attempts: 1, leaseToken: null });
      },
    });
    expect(await targets(job)).toMatchObject([{ recipientId: recipient.id, state: "created", processedAt: expect.any(Date) }]);
    const [notification] = await effects(job);
    expect(notification).toMatchObject({ organizationId: job.organizationId, sourceEventId: job.eventId, recipientId: recipient.id });
    const retained = await db.notification.update({
      where: { id: notification.id }, data: { readAt: notification.createdAt, dismissedAt: notification.createdAt },
    });
    const settled = await durable(job);
    const outcomes = await targets(job);
    await bull.remove(outboxJobId(job));
    await tick();
    expect(await state(job)).toBe("unknown");
    await enqueue(job);
    await waitForState(job, "completed");
    expect(await effects(job)).toEqual([retained]);
    expect(await durable(job)).toEqual(settled);
    expect(await targets(job)).toEqual(outcomes);
  });
});

it("processes a grant revocation through the production queue and suppresses the original recipient", async () => {
  const { org, owner, project, recipient, job } = await setup();
  await projects.revoke(owner.userId, org, project.id, recipient.id, "worker-test");
  await tick();
  await consume(() => waitForState(job, "completed"));
  expect(await targets(job)).toMatchObject([{ state: "suppressed", processedAt: expect.any(Date) }]);
  expect(await durable(job)).toMatchObject({ state: "completed" });
  expect(await effects(job)).toEqual([]);
  const outcomes = await targets(job);
  await projects.grant(owner.userId, org, project.id, recipient.id, "worker-test");
  expect(await notifications.process(job)).toBe("already_completed");
  expect(await targets(job)).toEqual(outcomes);
  expect(await effects(job)).toEqual([]);
});

it.each(["disabled user", "removed member", "auditor", "archived project", "archived task", "archived organization"])(
  "suppresses a pending recipient after a change to %s", async change => {
    const { job, recipient, owner, org, project, task } = await setup();
    const at = new Date();
    if (change === "disabled user") await db.user.update({ where: { id: recipient.userId }, data: { disabledAt: at } });
    const expected = { role: "member", joinedAt: recipient.joinedAt.toISOString(), enabled: true } as const;
    if (change === "removed member") await organizations.remove(owner.userId, org, recipient.id, expected, "worker-test");
    if (change === "auditor") await organizations.changeRole(owner.userId, org, recipient.id, "auditor", expected, "worker-test");
    if (change === "archived project") await projects.updateProject(owner.userId, org, project.id, { archived: true }, "worker-test");
    if (change === "archived task") await db.task.update({ where: { id: task.id }, data: { archivedAt: at } });
    if (change === "archived organization") await db.organization.update({ where: { id: org }, data: { archivedAt: at } });
    expect(await notifications.process(job)).toBe("completed");
    expect(await targets(job)).toMatchObject([{ state: "suppressed", processedAt: expect.any(Date) }]);
    expect(await effects(job)).toEqual([]);
  },
);

it("keeps the original recipient after rule edits and reassignment, and rejects a foreign envelope", async () => {
  const { job, org, recipient, owner, project, task, rule } = await setup();
  await workflow.update(owner.userId, org, project.id, rule.id, { toStatus: "BLOCKED", enabled: false }, "worker-test");
  await work.updateTask(owner.userId, org, project.id, task.id, 2, { assigneeId: owner.id });
  const foreign = { ...job, organizationId: randomUUID() };
  try {
    await enqueue(foreign);
    await consume(() => waitForState(foreign, "failed"));
  } finally {
    await bull.remove(outboxJobId(foreign));
  }
  expect(await durable(job)).toMatchObject({ state: "pending" });
  expect(await effects(job)).toEqual([]);
  expect(await notifications.process(job)).toBe("completed");
  expect(await effects(job)).toMatchObject([{ recipientId: recipient.id }]);
});

it("serializes concurrent deliveries, settles multiple targets and preserves a terminal suppression", async () => {
  const { job, org, owner, recipient } = await setup();
  const source = { organizationId: org, sourceEventId: job.eventId };
  const historical = await db.membership.create({
    data: { organization: { connect: { id: org } }, role: "member", user: { create: {
      normalizedEmail: `${randomUUID()}@example.test`, displayName: "Historical", passwordHash: "!",
    } } },
  });
  const processedAt = new Date();
  const suppressed = await db.notificationTarget.create({
    data: { ...source, recipientId: historical.id, state: "suppressed", createdAt: processedAt, processedAt },
  });
  await db.notificationTarget.create({ data: { ...source, recipientId: owner.id } });
  expect((await Promise.all([notifications.process(job), notifications.process(job)])).sort())
    .toEqual(["already_completed", "completed"]);
  expect((await effects(job)).map(item => item.recipientId).sort()).toEqual([owner.id, recipient.id].sort());
  expect(await targets(job)).toContainEqual(suppressed);
});

it("commits the notification before a concurrent revocation can take the organization lock", async () => {
  const { job, owner, org, project, recipient } = await setup();
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const processing = beforeCommit(async () => {
    ready.resolve();
    await resume.promise;
  }).process(job);
  await Promise.race([ready.promise, processing]);
  const revoke = projects.revoke(owner.userId, org, project.id, recipient.id, "worker-test");
  try {
    await expect.poll(async () => {
      const waiting = await pool.query(`
        SELECT FROM pg_stat_activity WHERE pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query LIKE 'SELECT id FROM organizations%FOR UPDATE'
      `);
      return waiting.rowCount;
    }).toBe(1);
    expect(await effects(job)).toEqual([]);
  } finally {
    resume.resolve();
    await Promise.all([processing, revoke]);
  }
  expect(await effects(job)).toHaveLength(1);
  expect(await targets(job)).toMatchObject([{ state: "created" }]);
});

it("completes zero-target creations, including the seeded payload shape and assignment revocations", async () => {
  const { org, owner, project, recipient, task, creation } = await setup();
  const legacyTask = await db.task.create({ data: {
    organizationId: org, projectId: project.id, title: "Legacy fixture",
  } });
  const legacyActivity = await db.activity.create({ data: {
    organizationId: org, projectId: project.id, taskId: legacyTask.id,
    actorKind: "system", acceptedVersion: 1, kind: "task.created",
  } });
  const legacy = await db.outboxEvent.create({ data: {
    organizationId: org, activityId: legacyActivity.id, kind: "task.created", payload: { taskId: legacyTask.id },
  } });
  await projects.revoke(owner.userId, org, project.id, recipient.id, "worker-test");
  const revoked = await db.outboxEvent.findFirstOrThrow({ where: {
    organizationId: org, kind: "task.assignment_revoked", activity: { taskId: task.id },
  } });
  for (const eventId of [creation.id, legacy.id, revoked.id]) {
    const job = { organizationId: org, eventId, version: 1 as const };
    expect(await notifications.process(job)).toBe("completed");
    expect(await durable(job)).toMatchObject({ state: "completed", completedAt: expect.any(Date) });
    expect(await effects(job)).toEqual([]);
  }
});

it.each(["pending", "created", "suppressed"] as const)("keeps contradictory %s target data intact and fails the event", async outcome => {
  const { job, recipient, org } = await setup();
  const where = { organizationId: org, sourceEventId: job.eventId, recipientId: recipient.id };
  if (outcome !== "pending") await db.notificationTarget.updateMany({
    where, data: { state: outcome, processedAt: new Date() },
  });
  if (outcome !== "created") await db.notification.create({ data: where });
  const originalTargets = await targets(job);
  const originalEffects = await effects(job);
  expect(await notifications.process(job)).toBe("TARGET_OUTCOME_INCONSISTENT");
  expect(await durable(job)).toMatchObject({ state: "failed", errorCode: "TARGET_OUTCOME_INCONSISTENT" });
  expect(await notifications.process(job)).toBe("already_failed");
  expect(await targets(job)).toEqual(originalTargets);
  expect(await effects(job)).toEqual(originalEffects);
});

it.each([
  ["task.updated", 2, "EVENT_CONTRACT_UNSUPPORTED"],
  ["task.updated", 1, "EVENT_PAYLOAD_INVALID"],
  ["task.created", 1, "EVENT_SCOPE_INVALID"],
] as const)("rejects invalid durable event kind %s at version %s", async (kind, payloadVersion, failure) => {
  const { org, project, update } = await setup();
  const activity = await db.activity.create({
    data: { organizationId: org, projectId: project.id, kind: "task.updated", actorKind: "system" },
  });
  const payload = failure === "EVENT_PAYLOAD_INVALID" ? { activityId: update.activityId, projectId: project.id }
    : { activityId: activity.id, projectId: project.id };
  const row = await db.outboxEvent.create({ data: { organizationId: org, activityId: activity.id, kind, payloadVersion, payload } });
  const job = { organizationId: org, eventId: row.id, version: 1 as const };
  expect(await notifications.process(job)).toBe(failure);
  expect(await durable(job)).toMatchObject({ state: "failed", errorCode: failure });
});

it("rolls back after PostgreSQL disconnects before commit and recovers the retained failed job", async () => {
  const { job } = await setup();
  await tick();
  await consume(() => waitForState(job, "failed"), beforeCommit(async client => {
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    await pool.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
  }));
  expect(await effects(job)).toEqual([]);
  expect(await targets(job)).toMatchObject([{ state: "pending", processedAt: null }]);
  expect(await durable(job)).toMatchObject({ state: "dispatched", attempts: 1 });
  await due(job);
  await tick();
  await consume(() => waitForState(job, "completed"));
  expect(await durable(job)).toMatchObject({ state: "completed", attempts: 2 });
  expect(await effects(job)).toHaveLength(1);
});

it("reconciles a missing job and fences durable processing when the delivery budget is exhausted", async () => {
  const { job } = await setup();
  await tick();
  await bull.remove(outboxJobId(job));
  await due(job);
  await tick();
  expect(await state(job)).toBe("waiting");
  const failing = beforeCommit(client => client.query("SELECT 1 / 0"));
  await consume(() => waitForState(job, "failed"), failing);
  await due(job);
  await tick();
  expect(await durable(job)).toMatchObject({ state: "failed", attempts: 2, errorCode: "DISPATCH_ATTEMPTS_EXHAUSTED" });
  expect(await notifications.process(job)).toBe("already_failed");
  expect(await targets(job)).toMatchObject([{ state: "pending" }]);
  expect(await effects(job)).toEqual([]);
});

it("recovers a retained completed queue job when PostgreSQL still records pending effects", async () => {
  const { job } = await setup();
  await tick();
  const noCommit = new Worker(outboxQueueName, async () => {}, { connection });
  try {
    await waitForState(job, "completed");
  } finally {
    await noCommit.close();
  }
  expect(await targets(job)).toMatchObject([{ state: "pending" }]);
  await due(job);
  await tick();
  await consume(() => waitForState(job, "completed"));
  expect(await durable(job)).toMatchObject({ state: "completed", attempts: 2 });
  expect(await effects(job)).toHaveLength(1);
});

it("waits for the active job during graceful close and does not take another job", async () => {
  const first = await setup();
  const second = await setup();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const worker = createNotificationWorker({ ...workerConfig, NOTIFICATION_WORKER_CONCURRENCY: 1 }, {
    async process(job) {
      started.resolve();
      await resume.promise;
      return notifications.process(job);
    },
  }, log);
  const running = worker.run();
  try {
    await enqueue(first.job);
    await started.promise;
    await enqueue(second.job);
    const close = worker.close();
    expect(await state(first.job)).toBe("active");
    resume.resolve();
    await close;
    expect(await state(first.job)).toBe("completed");
    expect(await state(second.job)).toBe("waiting");
  } finally {
    resume.resolve();
    await worker.close();
    await running;
  }
});

it("redelivers a stalled job after the worker disconnects between commit and acknowledgment", async () => {
  const { job } = await setup();
  const committed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const worker = createNotificationWorker(workerConfig, {
    async process(payload) {
      const outcome = await notifications.process(payload);
      committed.resolve();
      await resume.promise;
      return outcome;
    },
  }, log);
  const running = worker.run();
  try {
    await tick();
    await committed.promise;
    expect(await state(job)).toBe("active");
    expect(await durable(job)).toMatchObject({ state: "completed", attempts: 1 });
    await worker.close(true);
    // Simulate the elapsed crash-recovery timeout without waiting for the production TTL.
    const redis = new Redis(connection);
    try {
      await redis.pexpire(bull.toKey(outboxJobId(job)) + ":lock", 1);
      await redis.pexpire(bull.toKey("stalled-check"), 1);
    } finally {
      redis.disconnect();
    }
  } finally {
    resume.resolve();
    await worker.close(true);
    await running;
  }
  expect(await state(job)).toBe("active");
  const retained = await effects(job);
  const replacement = new Worker(outboxQueueName, createNotificationProcessor(notifications, log), {
    connection, stalledInterval: 100,
  });
  try {
    await waitForState(job, "completed");
  } finally {
    await replacement.close();
  }
  expect(await effects(job)).toEqual(retained);
  expect(retained).toHaveLength(1);
}, 10_000);
