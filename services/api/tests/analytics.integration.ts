import { createHmac, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { createProjectService } from "../src/projects/service.js";
import { createAnalyticsScheduler } from "../src/analytics/scheduler.js";
import { createAnalyticsService } from "../src/analytics/service.js";
import { createOrganizationService } from "../src/organizations/service.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 8 });
const authSecret = Buffer.alloc(32, 19).toString("base64url");
const parsed = parseEnvironment({
  POSTGRES_PASSWORD: "synthetic-test-password",
  REDIS_PASSWORD: "synthetic-test-password",
  AUTH_JWT_SECRET: authSecret,
  AUTH_TRUSTED_ORIGIN: "http://localhost:3000",
});
if (!parsed.success) throw new Error("Invalid synthetic integration configuration");
const projects = createProjectService(db);
const analytics = createAnalyticsService(db);
const organizations = createOrganizationService(db);
const schedulerConfig = {
  ANALYTICS_SCHEDULER_POLL_MS: 300_000,
  ANALYTICS_SCHEDULER_BATCH_SIZE: 1,
  ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE: 1,
};

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
afterAll(async () => {
  await Promise.all([db.$disconnect(), pool.end()]);
});

async function fixture(includeOtherProject = true) {
  const organization = await db.organization.create({
    data: { name: "Analytics test organization", slug: `analytics-${randomUUID()}` },
  });
  async function membership(role: string, organizationId = organization.id) {
    const user = await db.user.create({
      data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: role, passwordHash: "!" },
    });
    const member = await db.membership.create({
      data: { organizationId, userId: user.id, role },
    });
    return { user, member };
  }
  const owner = await membership("owner");
  const manager = await membership("manager");
  const member = await membership("member");
  const outsiderOrganization = await db.organization.create({
    data: { name: "Other analytics organization", slug: `analytics-other-${randomUUID()}` },
  });
  const outsider = await membership("owner", outsiderOrganization.id);
  const otherProjectOwner = await membership("owner");
  const project = await projects.createProject(
    owner.user.id, organization.id, `AN-${randomUUID().slice(0, 8)}`, "Analytics fixture", "analytics-test",
  );
  await projects.grant(owner.user.id, organization.id, project.id, manager.member.id, "analytics-test");
  await projects.grant(owner.user.id, organization.id, project.id, member.member.id, "analytics-test");
  const otherProject = includeOtherProject
    ? await projects.createProject(
      otherProjectOwner.user.id, organization.id, `AN-${randomUUID().slice(0, 8)}`, "Separate fixture", "analytics-test",
    )
    : project;
  return { organization, outsiderOrganization, owner, manager, member, outsider, project, otherProject };
}

function actor(userId: string) {
  const sessionId = randomUUID();
  const app = createApp(
    { postgres: async () => true, redis: async () => true, analytics: async () => true },
    () => true,
    {
      sessions: { authenticate: async () => ({ identity: { id: userId }, sessionId }) },
      redis: { eval: async () => 1 } as never,
      ensureRedisReady: async () => {},
      config: parsed.data,
      prisma: db,
    } as unknown as AuthDependencies,
  );
  return { app, sessionId };
}

function apiPath(org: string, project: string) {
  return `/api/v1/organizations/${org}/projects/${project}/analytics`;
}

function scopedSchedulerPool(organizationIds: string[], source = pool) {
  return {
    connect: async () => {
      const client = await source.connect();
      return {
        query: async (sql: string, values?: unknown[]) => {
          if (sql.includes("FROM organizations") && sql.includes("ORDER BY id LIMIT")) {
            const query = sql.includes("id <= $1::uuid")
              ? `SELECT id FROM organizations WHERE archived_at IS NULL AND id=ANY($3::uuid[])
                  AND id <= $1::uuid ORDER BY id LIMIT $2`
              : `SELECT id FROM organizations WHERE archived_at IS NULL AND id=ANY($3::uuid[])
                  AND ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2`;
            return client.query(query, [...(values ?? []), organizationIds] as never);
          }
          return client.query(sql, values as never);
        },
        release: () => client.release(),
      };
    },
  } as never;
}

async function waitForOrganizationLockWaiters(expected: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows: [result] } = await pool.query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query LIKE '%FROM organizations%'
        AND query LIKE '%FOR UPDATE%'
    `);
    if (result.count >= expected) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`Expected ${expected} transaction(s) waiting for the organization lock`);
}

function mutate(who: ReturnType<typeof actor>, path: string, body: object, origin = "http://localhost:3000") {
  const proof = createHmac("sha256", Buffer.from(authSecret, "base64url"))
    .update(`csrf:${who.sessionId}`).digest("base64url");
  return request(who.app).post(path)
    .set("Origin", origin)
    .set("X-CSRF-Token", proof)
    .set("Cookie", [`ws_access=fake`, `ws_csrf=${proof}`])
    .set("Content-Type", "application/json")
    .send(body);
}

it("schedules bounded daily jobs fairly across organizations and drains after restart", async () => {
  const a = await fixture();
  const b = await fixture();
  const projectsInA = [
    a.project,
    await projects.createProject(a.owner.user.id, a.organization.id, `AN-${randomUUID().slice(0, 8)}`, "Second A", "analytics-test"),
  ];
  const projectsInB = [
    b.project,
    await projects.createProject(b.owner.user.id, b.organization.id, `AN-${randomUUID().slice(0, 8)}`, "Second B", "analytics-test"),
  ];
  const instant = new Date(Date.now() + 60_000);
  const clock = () => instant;
  const schedulerPool = scopedSchedulerPool([a.organization.id, b.organization.id]);
  const scheduler = createAnalyticsScheduler(schedulerPool, schedulerConfig, clock);
  expect(await scheduler.tick()).toBe(1);
  expect(await scheduler.tick()).toBe(1);
  const restarted = createAnalyticsScheduler(schedulerPool, schedulerConfig, clock);
  for (let i = 0; i < 6; i += 1) await restarted.tick();
  const count = await db.analyticsJob.count({
    where: { snapshotDate: new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate())), metricVersion: 1,
      projectId: { in: [...projectsInA, ...projectsInB].map(project => project.id) } },
  });
  expect(count).toBe(4);
  const firstOrganizations = await db.analyticsJob.findMany({
    where: { projectId: { in: [...projectsInA, ...projectsInB].map(project => project.id) } },
    select: { organizationId: true, requestSource: true, metricVersion: true },
  });
  expect(new Set(firstOrganizations.map(row => row.organizationId))).toEqual(new Set([a.organization.id, b.organization.id]));
  expect(firstOrganizations.every(row => row.requestSource === "scheduled" && row.metricVersion === 1)).toBe(true);
});

it("rolls back scheduler writes and deduplicates overlapping scheduled ticks", async () => {
  const f = await fixture(false);
  const now = () => new Date("2099-12-11T00:15:00.000Z");
  const isolatedPool = scopedSchedulerPool([f.organization.id]);
  const concurrent = await Promise.all([
    createAnalyticsScheduler(isolatedPool, {
      ...schedulerConfig, ANALYTICS_SCHEDULER_BATCH_SIZE: 1,
    }, now).tick(),
    createAnalyticsScheduler(isolatedPool, {
      ...schedulerConfig, ANALYTICS_SCHEDULER_BATCH_SIZE: 1,
    }, now).tick(),
  ]);
  expect(concurrent.reduce((sum, value) => sum + value, 0)).toBe(1);
  const wrapped = {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (sql === "COMMIT") throw new Error("synthetic analytics commit failure");
          return client.query(sql, params);
        },
        release: () => client.release(),
      };
    },
  };
  await expect(createAnalyticsScheduler(scopedSchedulerPool([f.organization.id], wrapped as never), {
    ...schedulerConfig, ANALYTICS_SCHEDULER_BATCH_SIZE: 10,
  }, () => new Date("2099-12-12T00:15:00.000Z")).tick()).rejects.toThrow("synthetic analytics commit failure");
  expect(await db.analyticsJob.count({
    where: { organizationId: f.organization.id, snapshotDate: new Date("2099-12-12T00:00:00.000Z") },
  })).toBe(0);
});

it("serializes refresh and organization membership revocation with the organization lock", async () => {
  const f = await fixture();

  await organizations.remove(
    f.owner.user.id, f.organization.id, f.manager.member.id,
    { role: "manager", joinedAt: f.manager.member.joinedAt.toISOString(), enabled: true }, "analytics-membership-lock-revoke",
  );
  await expect(analytics.refresh(
    f.manager.user.id, f.organization.id, f.project.id,
  )).rejects.toMatchObject({ status: 404 });
  expect(await db.analyticsJob.count({
    where: { organizationId: f.organization.id, projectId: f.project.id },
  })).toBe(0);

  const f2 = await fixture();
  const refreshed = await analytics.refresh(
    f2.owner.user.id, f2.organization.id, f2.project.id,
  );
  expect(refreshed.repeated).toBe(false);
  await organizations.remove(
    f2.owner.user.id, f2.organization.id, f2.manager.member.id,
    { role: "manager", joinedAt: f2.manager.member.joinedAt.toISOString(), enabled: true }, "analytics-membership-lock-after-refresh",
  );
  await expect(analytics.refresh(
    f2.manager.user.id, f2.organization.id, f2.project.id,
  )).rejects.toMatchObject({ status: 404 });
  const jobs = await db.analyticsJob.findMany({
    where: { organizationId: f2.organization.id, projectId: f2.project.id },
  });
  expect(jobs).toHaveLength(1);
  expect(jobs[0].requestedById).toBe(f2.owner.member.id);
});

it("serializes refresh and project revocation with the organization lock", async () => {
  const f = await fixture();
  const holder = await pool.connect();
  let transactionOpen = false;
  let refreshFirst: ReturnType<typeof analytics.refresh> | undefined;
  let revokeSecond: ReturnType<typeof projects.revoke> | undefined;
  try {
    await holder.query("BEGIN");
    transactionOpen = true;
    await holder.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [f.organization.id]);
    refreshFirst = analytics.refresh(f.owner.user.id, f.organization.id, f.project.id);
    await waitForOrganizationLockWaiters(1);
    revokeSecond = projects.revoke(
      f.owner.user.id, f.organization.id, f.project.id, f.manager.member.id, "analytics-lock-test",
    );
    await waitForOrganizationLockWaiters(2);
    await holder.query("COMMIT");
    transactionOpen = false;
    const refreshed = await refreshFirst;
    await revokeSecond;
    expect(refreshed.repeated).toBe(false);
    const jobs = await db.analyticsJob.findMany({
      where: { organizationId: f.organization.id, projectId: f.project.id },
    });
    expect(jobs).toHaveLength(1);
    await expect(analytics.refresh(
      f.manager.user.id, f.organization.id, f.project.id,
    )).rejects.toMatchObject({ status: 404 });
  } finally {
    try {
      if (transactionOpen) await holder.query("ROLLBACK");
      const pending: Promise<unknown>[] = [];
      if (refreshFirst) pending.push(refreshFirst);
      if (revokeSecond) pending.push(revokeSecond);
      await Promise.allSettled(pending);
    } finally {
      holder.release();
    }
  }

  const f2 = await fixture();
  const secondHolder = await pool.connect();
  let secondTransactionOpen = false;
  let revokeFirst: ReturnType<typeof projects.revoke> | undefined;
  let refreshSecond: ReturnType<typeof analytics.refresh> | undefined;
  try {
    await secondHolder.query("BEGIN");
    secondTransactionOpen = true;
    await secondHolder.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [f2.organization.id]);
    revokeFirst = projects.revoke(
      f2.owner.user.id, f2.organization.id, f2.project.id, f2.manager.member.id, "analytics-lock-test",
    );
    await waitForOrganizationLockWaiters(1);
    refreshSecond = analytics.refresh(f2.manager.user.id, f2.organization.id, f2.project.id);
    await waitForOrganizationLockWaiters(2);
    await secondHolder.query("COMMIT");
    secondTransactionOpen = false;
    await revokeFirst;
    await expect(refreshSecond).rejects.toMatchObject({ status: 404 });
    await expect(db.analyticsJob.count({
      where: { organizationId: f2.organization.id, projectId: f2.project.id },
    })).resolves.toBe(0);
  } finally {
    try {
      if (secondTransactionOpen) await secondHolder.query("ROLLBACK");
      const pending: Promise<unknown>[] = [];
      if (revokeFirst) pending.push(revokeFirst);
      if (refreshSecond) pending.push(refreshSecond);
      await Promise.allSettled(pending);
    } finally {
      secondHolder.release();
    }
  }
});

it("authorizes project reads and refreshes, deduplicates concurrent requests, and enforces CSRF", async () => {
  const f = await fixture();
  const path = apiPath(f.organization.id, f.project.id);
  await request(actor(f.manager.user.id).app).get(path).set("Cookie", "ws_access=fake").expect(200);
  const { rows: [snapshot] } = await pool.query<{ snapshot_date: string }>(
    "SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS snapshot_date",
  );
  await pool.query(`
    INSERT INTO analytics_jobs(organization_id,project_id,snapshot_date,metric_version,request_source,next_attempt_at)
    VALUES($1,$2,$3::date,1,'scheduled',clock_timestamp())
  `, [f.organization.id, f.project.id, snapshot.snapshot_date]);
  const refresh = `${path}/refresh`;
  const requests = await Promise.all([
    mutate(actor(f.owner.user.id), refresh, {}),
    mutate(actor(f.manager.user.id), refresh, {}),
  ]);
  expect(requests.map(response => response.status)).toEqual([200, 200]);
  expect(requests[0].body.job.id).toBe(requests[1].body.job.id);
  expect(requests.every(response => response.body.repeated === true)).toBe(true);
  expect((await db.analyticsJob.findUniqueOrThrow({ where: { id: requests[0].body.job.id } }))
    .requestSource).toBe("scheduled");
  expect(await db.analyticsJob.count({ where: {
    organizationId: f.organization.id, projectId: f.project.id,
    snapshotDate: new Date(`${snapshot.snapshot_date}T00:00:00.000Z`), metricVersion: 1,
  } })).toBe(1);
  await mutate(actor(f.member.user.id), refresh, {}).expect(403);
  await mutate(actor(f.manager.user.id), refresh, {}, "https://wrong-origin.example").expect(403);
  await request(actor(f.manager.user.id).app).post(refresh).set("Cookie", "ws_access=fake")
    .set("Origin", "http://localhost:3000").send({}).expect(403);
  await request(actor(f.outsider.user.id).app).get(apiPath(f.organization.id, f.project.id))
    .set("Cookie", "ws_access=fake").expect(404);
  await request(actor(f.manager.user.id).app).get(apiPath(f.organization.id, f.otherProject.id))
    .set("Cookie", "ws_access=fake").expect(404);
  await request(actor(f.owner.user.id).app).get(apiPath(f.outsider.member.organizationId, f.project.id))
    .set("Cookie", "ws_access=fake").expect(404);
});

it("revalidates revoked project access and keeps completed history when a refresh is pending or failed", async () => {
  const f = await fixture();
  const path = apiPath(f.organization.id, f.project.id);
  const snapshot = new Date("2026-12-09T00:00:00.000Z");
  await pool.query(`
    WITH stamp AS (SELECT clock_timestamp() AS instant)
    INSERT INTO analytics_jobs(
      organization_id,project_id,snapshot_date,metric_version,request_source,state,
      completed_at,as_of,computed_at,result,created_at,next_attempt_at
    )
    SELECT $1::uuid,$2::uuid,$3::date,1,'scheduled','completed',stamp.instant,stamp.instant,stamp.instant,
      jsonb_build_object('version',1,'organizationId',$1::uuid::text,'projectId',$2::uuid::text,
        'health','{}'::jsonb,'workload','{}'::jsonb,'cycleTime','{}'::jsonb,'delivery','{}'::jsonb),
      stamp.instant,stamp.instant FROM stamp
  `, [f.organization.id, f.project.id, snapshot]);
  const owner = actor(f.owner.user.id);
  await mutate(owner, `${path}/refresh`, {}).expect(200);
  const latest = await request(owner.app).get(path).set("Cookie", "ws_access=fake").expect(200);
  expect(latest.body.result.version).toBe(1);
  expect(latest.body.freshness.stale).toBe(true);
  expect(latest.body.job.state).toMatch(/pending|leased|dispatched/);

  const failed = await fixture();
  await pool.query(`
    WITH stamp AS (SELECT clock_timestamp() AS instant)
    INSERT INTO analytics_jobs(
      organization_id,project_id,snapshot_date,metric_version,request_source,state,
      attempts,completed_at,error_code,created_at,next_attempt_at
    )
    SELECT $1::uuid,$2::uuid,(stamp.instant AT TIME ZONE 'UTC')::date,1,'scheduled','failed',8,
      stamp.instant,'FASTAPI_UNAVAILABLE',stamp.instant,stamp.instant FROM stamp
  `, [failed.organization.id, failed.project.id]);
  const inspect = await request(actor(failed.member.user.id).app)
    .get(apiPath(failed.organization.id, failed.project.id)).set("Cookie", "ws_access=fake").expect(200);
  expect(inspect.body.job).toMatchObject({ state: "failed", errorCode: "FASTAPI_UNAVAILABLE" });
  expect(JSON.stringify(inspect.body)).not.toMatch(/traceback|password|token|Bearer/i);
  await projects.revoke(f.owner.user.id, f.organization.id, f.project.id, f.manager.member.id, "analytics-test");
  await request(actor(f.manager.user.id).app).get(path).set("Cookie", "ws_access=fake").expect(404);
  await db.membership.update({ where: { id: f.member.member.id }, data: { removedAt: new Date() } });
  await request(actor(f.member.user.id).app).get(path).set("Cookie", "ws_access=fake").expect(404);
  await mutate(actor(f.member.user.id), `${path}/refresh`, {}).expect(404);
});
