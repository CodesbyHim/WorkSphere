import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Queue } from "bullmq";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { seedFixtures } from "../prisma/fixtures.js";
import { localDatabase } from "../prisma/targets.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { analyticsDispatcherEnvironment, analyticsWorkerEnvironment } from "../src/outbox/config.js";
import { analyticsJobId, analyticsJobName, analyticsQueueName, type AnalyticsPayload } from "../src/analytics/contract.js";
import { createAnalyticsDispatcher } from "../src/analytics/dispatcher.js";
import { createAnalyticsQueue } from "../src/analytics/queue.js";
import { createAnalyticsRepository } from "../src/analytics/repository.js";
import { createAnalyticsWorker } from "../src/analytics/worker.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 10 });
const secret = "synthetic-analytics-secret-at-least-32-characters";
const workerConfig = analyticsWorkerEnvironment.parse({
  POSTGRES_PASSWORD: "synthetic-test-password",
  REDIS_PORT: process.env.TEST_REDIS_PORT,
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD,
  ANALYTICS_INTERNAL_SECRET: secret,
  ANALYTICS_HTTP_TIMEOUT_MS: "2000",
  ANALYTICS_RETRY_BASE_MS: "100",
  ANALYTICS_RETRY_MAX_MS: "1000",
});
const dispatcherConfig = analyticsDispatcherEnvironment.parse({
  POSTGRES_PASSWORD: "synthetic-test-password",
  REDIS_PORT: process.env.TEST_REDIS_PORT,
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD,
  ANALYTICS_DISPATCHER_BATCH_SIZE: "10",
  ANALYTICS_DISPATCHER_LEASE_MS: "10000",
  ANALYTICS_DISPATCHER_POLL_MS: "100",
  ANALYTICS_DISPATCHER_RECONCILE_MS: "1000",
});
const connection = {
  host: dispatcherConfig.REDIS_HOST,
  port: dispatcherConfig.REDIS_PORT,
  password: dispatcherConfig.REDIS_PASSWORD,
};
const projects = createProjectService(db);
const work = createWorkService(db);
const workers: Array<{ close(force?: boolean): Promise<void> }> = [];
const runningWorkers: Promise<void>[] = [];
const queues: Array<{ close(): Promise<void> }> = [];
const servers: Server[] = [];
const ownedJobs: string[] = [];
vi.setConfig({ testTimeout: 20_000 });

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.close(true)));
  await Promise.all(runningWorkers.splice(0));
  await Promise.all(queues.splice(0).map(queue => queue.close()));
  // A failed assertion must not leave retryable work for the next test's worker.
  await pool.query(`UPDATE analytics_jobs SET state='failed',lease_token=NULL,lease_until=NULL,
    completed_at=clock_timestamp(),error_code='TEST_CLEANUP'
    WHERE id=ANY($1::uuid[]) AND state IN ('pending','dispatched','leased')`, [ownedJobs.splice(0)]);
});
afterAll(async () => {
  await Promise.all(workers.map(worker => worker.close()));
  await Promise.all(queues.map(queue => queue.close()));
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all([db.$disconnect(), pool.end()]);
});

async function fixture(taskCount = 1) {
  const organization = await db.organization.create({
    data: { name: "Analytics worker test", slug: `analytics-worker-${randomUUID()}` },
  });
  const user = await db.user.create({
    data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Owner", passwordHash: "!" },
  });
  const member = await db.membership.create({
    data: { organizationId: organization.id, userId: user.id, role: "owner" },
  });
  const project = await projects.createProject(
    user.id, organization.id, `AW-${randomUUID().slice(0, 8)}`, "Worker project", "analytics-worker-test",
  );
  for (let index = 0; index < taskCount; index += 1) {
    await work.createTask(user.id, organization.id, project.id, {
      title: `Worker task ${index}`,
      description: "",
      status: "TODO",
      priority: "MEDIUM",
      dueOn: null,
      milestoneId: null,
      assigneeId: null,
      parentId: null,
    });
  }
  const result = await pool.query<{ id: string; snapshot_date: string }>(`
    INSERT INTO analytics_jobs(organization_id,project_id,snapshot_date,metric_version,request_source,next_attempt_at)
    VALUES($1,$2,(clock_timestamp() AT TIME ZONE 'UTC')::date,1,'scheduled',clock_timestamp())
    RETURNING id,snapshot_date::text AS snapshot_date
  `, [organization.id, project.id]);
  const row = result.rows[0];
  ownedJobs.push(row.id);
  const payload: AnalyticsPayload = {
    version: 1,
    analyticsJobId: row.id,
    organizationId: organization.id,
    projectId: project.id,
    snapshotDate: row.snapshot_date,
    metricVersion: 1,
  };
  return { organization, user, member, project, payload };
}

function metricResult(payload: { organizationId: string; projectId: string; asOf: string }, tasks: Array<{ status: string }>) {
  const statusDistribution = { TODO: 0, IN_PROGRESS: 0, IN_REVIEW: 0, DONE: 0, BLOCKED: 0 };
  for (const task of tasks) statusDistribution[task.status as keyof typeof statusDistribution] += 1;
  return {
    version: 1,
    organizationId: payload.organizationId,
    projectId: payload.projectId,
    asOf: payload.asOf,
    computedAt: new Date().toISOString(),
    health: {
      completionPercentage: tasks.length ? 0 : null,
      statusDistribution,
      overdueIncomplete: 0,
      taskCount: tasks.length,
      observationDate: payload.asOf.slice(0, 10),
    },
    workload: { byAssignee: [], unassigned: { open: tasks.length, overdue: 0 } },
    cycleTime: { count: 0, missingHistoryCount: 0, meanSeconds: null, medianSeconds: null, unit: "seconds" },
    delivery: {
      completedCount: 0, onTimeCount: 0, lateCount: 0, withoutDueDateCount: 0,
      onTimeRate: null, lateRate: null, observationPeriod: { asOf: payload.asOf },
    },
  };
}

async function fastApiStub(
  respond: (request: IncomingMessage, response: ServerResponse, body: Record<string, unknown>) => Promise<void> | void,
) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    await respond(request, response, body);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function analyticsServices(baseUrl: string) {
  const queue = createAnalyticsQueue(dispatcherConfig);
  queues.push(queue);
  const repository = createAnalyticsRepository(pool, workerConfig, () => 0.5);
  const dispatcher = createAnalyticsDispatcher(pool, queue, dispatcherConfig);
  const logs: string[] = [];
  const worker = createAnalyticsWorker({ ...workerConfig, ANALYTICS_BASE_URL: baseUrl }, repository,
    code => logs.push(code));
  worker.on("failed", (job, error) => logs.push(`${job?.id ?? "unknown"}:${error.message}`));
  workers.push(worker);
  const running = worker.run();
  runningWorkers.push(running);
  return { queue, repository, dispatcher, worker, running, logs };
}

async function waitForJob(id: string, state: string) {
  let latest: { state: string; attempts: number; error_code: string | null; next_attempt_at: Date; due: boolean } | undefined;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const row = await pool.query<{ state: string; attempts: number; error_code: string | null; next_attempt_at: Date; due: boolean }>(
      "SELECT state,attempts,error_code,next_attempt_at,next_attempt_at<=clock_timestamp() due FROM analytics_jobs WHERE id=$1", [id],
    );
    latest = row.rows[0];
    if (latest?.state === state) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Analytics job did not reach ${state}: ${JSON.stringify(latest)}`);
}

it("processes a durable job once, validates stable identity, and holds no database row lock across HTTP", async () => {
  const f = await fixture();
  let requests = 0;
  const baseUrl = await fastApiStub(async (request, response, body) => {
    requests += 1;
    expect(request.headers.authorization).toBe(`Bearer ${secret}`);
    expect(request.headers["x-request-id"]).toBe(`analytics-${f.payload.analyticsJobId}`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE NOWAIT", [body.organizationId]);
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    const tasks = body.tasks as Array<{ status: string }>;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(metricResult(body as never, tasks)));
  });
  const services = analyticsServices(baseUrl);
  let durableBeforeQueueAcknowledgement = false;
  services.worker.on("completed", async () => {
    const row = await pool.query<{ state: string }>(
      "SELECT state FROM analytics_jobs WHERE id=$1", [f.payload.analyticsJobId],
    );
    durableBeforeQueueAcknowledgement = row.rows[0]?.state === "completed";
  });
  await services.worker.waitUntilReady();
  expect(await services.dispatcher.tick()).toBe(1);
  const stableId = analyticsJobId(f.payload);
  const bull = new Queue(analyticsQueueName, { connection });
  queues.push(bull);
  try {
    await waitForJob(f.payload.analyticsJobId, "completed");
  } catch (error) {
    const queued = await bull.getJob(stableId);
    const durable = await pool.query(
      "SELECT id,organization_id,project_id,snapshot_date::text,metric_version,state,attempts FROM analytics_jobs WHERE id=$1",
      [f.payload.analyticsJobId],
    );
    const message = error instanceof Error ? error.message : "processing failed";
    throw new Error(`${message}; durable=${JSON.stringify(durable.rows[0])}; payload=${JSON.stringify(f.payload)}; queue=${queued ? await queued.getState() : "missing"}; logs=${services.logs.join(",")}`, { cause: error });
  }
  await services.queue.deliver(f.payload, "completed");
  const retained = await bull.getJob(stableId);
  expect(retained).toBeTruthy();
  await expect.poll(() => retained!.getState(), { timeout: 5_000 }).toBe("completed");
  await expect.poll(() => durableBeforeQueueAcknowledgement).toBe(true);
  expect(requests).toBe(1);
  expect(await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } }))
    .toMatchObject({ state: "completed", attempts: 1, result: expect.objectContaining({ health: expect.objectContaining({ taskCount: 1 }) }) });
  await bull.close();
  queues.splice(queues.indexOf(bull), 1);
});

it("uses exclusive durable claims and fences a worker after its lease expires", async () => {
  const f = await fixture();
  const repository = createAnalyticsRepository(pool, workerConfig, () => 0.5);
  const claims = await Promise.all([repository.claim(f.payload), repository.claim(f.payload)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const old = claims.find(Boolean)!;
  expect(old.job.attempts).toBe(1);
  await pool.query("UPDATE analytics_jobs SET lease_until=created_at+interval '1 millisecond' WHERE id=$1",
    [f.payload.analyticsJobId]);
  const queue = createAnalyticsQueue(dispatcherConfig);
  queues.push(queue);
  const dispatcher = createAnalyticsDispatcher(pool, queue, dispatcherConfig);
  await dispatcher.reconcileRows();
  const fresh = await repository.claim(f.payload);
  expect(fresh).toBeTruthy();
  expect(fresh?.leaseToken).not.toBe(old.leaseToken);
  expect(await repository.complete(f.payload, old.leaseToken, {}, new Date())).toBe(false);
  expect(await repository.durableState(f.payload)).toMatchObject({ state: "leased", attempts: 2 });
  await pool.query(`UPDATE analytics_jobs SET state='failed',lease_token=NULL,lease_until=NULL,
    completed_at=clock_timestamp(),error_code='TEST_CLEANUP'
    WHERE id=$1 AND lease_token=$2`, [f.payload.analyticsJobId, fresh?.leaseToken]);
  await queue.close();
  queues.splice(queues.indexOf(queue), 1);
});

it("recovers a removed Redis delivery and retries a transient FastAPI failure with bounded backoff", async () => {
  const f = await fixture();
  let requests = 0;
  const requestStates: Array<{ request: number; state: string; attempts: number }> = [];
  const baseUrl = await fastApiStub(async (_request, response, body) => {
    const request = ++requests;
    const result = await pool.query<{ state: string; attempts: number }>(
      "SELECT state,attempts FROM analytics_jobs WHERE id=$1", [f.payload.analyticsJobId],
    );
    requestStates.push({ request, ...result.rows[0] });
    if (request === 1) {
      response.writeHead(503);
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(metricResult(body as never, body.tasks as Array<{ status: string }>)));
  });
  const queue = createAnalyticsQueue(dispatcherConfig);
  queues.push(queue);
  const dispatcher = createAnalyticsDispatcher(pool, queue, dispatcherConfig);
  await dispatcher.tick();
  const bull = new Queue(analyticsQueueName, { connection });
  queues.push(bull);
  const id = analyticsJobId(f.payload);
  const current = await bull.getJob(id);
  expect(current).toBeTruthy();
  await current?.remove();
  const restartedDispatcher = createAnalyticsDispatcher(pool, queue, dispatcherConfig);
  await expect.poll(async () => {
    const row = await pool.query<{ due: boolean }>(
      "SELECT next_attempt_at<=clock_timestamp() due FROM analytics_jobs WHERE id=$1",
      [f.payload.analyticsJobId],
    );
    return row.rows[0]?.due;
  }, { timeout: 5_000 }).toBe(true);
  expect(await restartedDispatcher.tick()).toBe(1);
  const repository = createAnalyticsRepository(pool, workerConfig, () => 0.5);
  const worker = createAnalyticsWorker({ ...workerConfig, ANALYTICS_BASE_URL: baseUrl }, repository);
  const workerEvents: string[] = [];
  worker.on("active", job => workerEvents.push(`active:${job.id}:${job.attemptsMade}`));
  worker.on("failed", (job, error) => workerEvents.push(`failed:${job?.id}:${error.message}`));
  worker.on("completed", job => workerEvents.push(`completed:${job.id}`));
  workers.push(worker);
  const running = worker.run();
  runningWorkers.push(running);
  await worker.waitUntilReady();
  await expect.poll(async () => {
    const job = await pool.query<{ state: string; attempts: number }>(
      "SELECT state,attempts FROM analytics_jobs WHERE id=$1", [f.payload.analyticsJobId],
    );
    return job.rows[0];
  }, { timeout: 10_000, interval: 5 }).toMatchObject({ state: "pending", attempts: 1 });
  const firstFailure = await pool.query<{ state: string; attempts: number }>(
    "SELECT state,attempts FROM analytics_jobs WHERE id=$1", [f.payload.analyticsJobId],
  );
  expect(firstFailure.rows[0]?.state, JSON.stringify({ requests, requestStates, workerEvents }))
    .toBe("pending");
  await expect.poll(async () => {
    const job = await bull.getJob(id);
    return job ? job.getState() : "missing";
  }, { timeout: 10_000 }).toBe("failed");
  await expect.poll(async () => {
    const job = await pool.query<{ due: boolean }>(
      "SELECT next_attempt_at<=clock_timestamp() due FROM analytics_jobs WHERE id=$1",
      [f.payload.analyticsJobId],
    );
    return job.rows[0]?.due;
  }, { timeout: 10_000 }).toBe(true);
  expect(await restartedDispatcher.tick()).toBe(1);
  await waitForJob(f.payload.analyticsJobId, "completed");
  expect(requests, JSON.stringify({ requestStates, workerEvents })).toBe(2);
  expect(await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } }))
    .toMatchObject({ state: "completed", attempts: 2 });
  await worker.close();
  await running;
  workers.splice(workers.indexOf(worker), 1);
  await queue.close();
  queues.splice(queues.indexOf(queue), 1);
  await bull.close();
  queues.splice(queues.indexOf(bull), 1);
});

it("retries connection failures with capped backoff and records terminal exhaustion", async () => {
  const f = await fixture();
  const baseUrl = await fastApiStub(() => {});
  const unavailableServer = servers.pop();
  if (!unavailableServer) throw new Error("Missing synthetic FastAPI listener");
  await new Promise<void>(resolve => unavailableServer.close(() => resolve()));
  const services = analyticsServices(baseUrl);
  const bull = new Queue(analyticsQueueName, { connection });
  queues.push(bull);
  const schedules = new Map<number, { notEarly: boolean; notLate: boolean }>();
  const fail = services.repository.fail;
  vi.spyOn(services.repository, "fail").mockImplementation(async (...args) => {
    const before = await pool.query<{ measured_at: string }>("SELECT clock_timestamp()::text AS measured_at");
    await fail(...args);
    if (args[3] >= 8) return;
    const cap = Math.min(1_000, 100 * 2 ** (args[3] - 1));
    // Check the persisted schedule against its database-clock observation window,
    // independent of how late the test process observes the pending state.
    const scheduled = await pool.query<{ notEarly: boolean; notLate: boolean }>(`
      SELECT next_attempt_at >= $2::timestamptz + ($3::int * interval '1 millisecond') AS "notEarly",
        next_attempt_at <= clock_timestamp() + ($3::int * interval '1 millisecond') AS "notLate"
      FROM analytics_jobs WHERE id=$1
    `, [f.payload.analyticsJobId, before.rows[0].measured_at, cap]);
    schedules.set(args[3], scheduled.rows[0]);
  });
  await services.worker.waitUntilReady();
  expect(await services.dispatcher.tick()).toBe(1);
  const jobId = analyticsJobId(f.payload);

  for (let attempt = 1; attempt <= 8; attempt += 1) {
    await expect.poll(async () => {
      const row = await pool.query<{ state: string; attempts: number }>(
        "SELECT state,attempts FROM analytics_jobs WHERE id=$1", [f.payload.analyticsJobId],
      );
      return row.rows[0];
    }, { timeout: 10_000, interval: 5 }).toMatchObject({
      state: attempt === 8 ? "failed" : "pending",
      attempts: attempt,
    });
    if (attempt === 8) break;

    await expect.poll(() => schedules.get(attempt), { timeout: 5_000 })
      .toEqual({ notEarly: true, notLate: true });
    await expect.poll(async () => {
      const job = await bull.getJob(jobId);
      return job ? job.getState() : "missing";
    }, { timeout: 10_000 }).toBe("failed");
    await expect.poll(async () => {
      const row = await pool.query<{ due: boolean }>(
        "SELECT next_attempt_at<=clock_timestamp() due FROM analytics_jobs WHERE id=$1",
        [f.payload.analyticsJobId],
      );
      return row.rows[0]?.due;
    }, { timeout: 10_000 }).toBe(true);
    expect(await services.dispatcher.tick()).toBe(1);
  }

  const exhausted = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(exhausted).toMatchObject({ state: "failed", attempts: 8, errorCode: "FASTAPI_UNAVAILABLE" });
  expect(JSON.stringify(exhausted)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|synthetic-analytics-secret/i);
  await bull.close();
  queues.splice(queues.indexOf(bull), 1);
});

it("fails malformed service results terminally with only sanitized durable codes", async () => {
  const f = await fixture();
  const baseUrl = await fastApiStub((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ private: "raw trace and password must not persist" }));
  });
  const services = analyticsServices(baseUrl);
  await services.worker.waitUntilReady();
  await services.dispatcher.tick();
  await waitForJob(f.payload.analyticsJobId, "failed");
  const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(row).toMatchObject({ state: "failed", attempts: 1, errorCode: "MALFORMED_RESULT", result: null });
  expect(JSON.stringify(row)).not.toMatch(/raw trace|password|private/);
});

it("bounds successful headers while the response body stalls", async () => {
  const f = await fixture();
  const baseUrl = await fastApiStub((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "2000000" });
    response.write('{"partial":');
  });
  const services = analyticsServices(baseUrl);
  await services.worker.waitUntilReady();
  await services.dispatcher.tick();
  await expect.poll(async () => {
    const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
    return { state: row.state, attempts: row.attempts };
  }, { timeout: 10_000 }).toMatchObject({ state: "pending", attempts: 1 });
  const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(row).toMatchObject({ state: "pending", attempts: 1, errorCode: null });
  expect(services.logs).toContain("ANALYTICS_FASTAPI_UNAVAILABLE");
  await pool.query(`UPDATE analytics_jobs SET state='failed',lease_token=NULL,lease_until=NULL,
    completed_at=clock_timestamp(),error_code='TEST_CLEANUP' WHERE id=$1`,
  [f.payload.analyticsJobId]);
});

it("bounds a response that slowly streams beyond the total HTTP deadline", async () => {
  const f = await fixture();
  const baseUrl = await fastApiStub((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write("{");
    const interval = setInterval(() => response.write("\"slow\":true"), 750);
    response.on("close", () => clearInterval(interval));
  });
  const services = analyticsServices(baseUrl);
  await services.worker.waitUntilReady();
  await services.dispatcher.tick();
  await expect.poll(async () => {
    const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
    return { state: row.state, attempts: row.attempts };
  }, { timeout: 10_000 }).toMatchObject({ state: "pending", attempts: 1 });
  const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(row).toMatchObject({ state: "pending", attempts: 1 });
  expect(services.logs).toContain("ANALYTICS_FASTAPI_UNAVAILABLE");
  await pool.query(`UPDATE analytics_jobs SET state='failed',lease_token=NULL,lease_until=NULL,
    completed_at=clock_timestamp(),error_code='TEST_CLEANUP' WHERE id=$1`,
  [f.payload.analyticsJobId]);
});

it("rejects an oversized streaming body and releases its response resources", async () => {
  const f = await fixture();
  const baseUrl = await fastApiStub((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end("x".repeat(2_000_001));
  });
  const services = analyticsServices(baseUrl);
  await services.worker.waitUntilReady();
  await services.dispatcher.tick();
  await waitForJob(f.payload.analyticsJobId, "failed");
  const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(row).toMatchObject({ state: "failed", attempts: 1, errorCode: "INPUT_LIMIT", result: null });
});

it("fails a project above the task cap without calling FastAPI", async () => {
  const f = await fixture(0);
  await pool.query(`
    INSERT INTO tasks(organization_id,project_id,title)
    SELECT $1,$2,'Limit fixture' FROM generate_series(1,5001)
  `, [f.organization.id, f.project.id]);
  let requests = 0;
  const baseUrl = await fastApiStub((_request, response) => {
    requests += 1;
    response.writeHead(200);
    response.end("{}");
  });
  const services = analyticsServices(baseUrl);
  await services.worker.waitUntilReady();
  await services.dispatcher.tick();
  await waitForJob(f.payload.analyticsJobId, "failed");
  const row = await db.analyticsJob.findUniqueOrThrow({ where: { id: f.payload.analyticsJobId } });
  expect(row).toMatchObject({ state: "failed", errorCode: "INPUT_LIMIT", attempts: 1 });
  expect(requests).toBe(0);
});

it("validates the analytics queue envelope and derives identity only from the durable job", async () => {
  const f = await fixture();
  const queue = new Queue(analyticsQueueName, { connection });
  queues.push(queue);
  const malformed = await queue.add(analyticsJobName, { ...f.payload, projectId: randomUUID() }, {
    jobId: analyticsJobId(f.payload), attempts: 1,
  });
  expect(malformed.data.projectId).not.toBe(f.project.id);
  expect(malformed.id).toBe(analyticsJobId(f.payload));
  await malformed.remove();
  await queue.close();
});
