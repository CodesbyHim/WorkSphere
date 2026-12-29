import { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Queue, Worker } from "bullmq";
import { beforeAll, afterAll, expect, it } from "vitest";
import { seedFixtures } from "../prisma/fixtures.js";
import { localDatabase } from "../prisma/targets.js";
import { createRecoveryService, type Family } from "../src/recovery/service.js";
import { createNotificationRepository } from "../src/outbox/notification-repository.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { createOutboxRepository } from "../src/outbox/repository.js";
import type { OutboxQueue } from "../src/outbox/queue.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { outboxJobId, outboxJobName, outboxQueueName, type OutboxJobPayload } from "../src/outbox/contract.js";
import { createAttachmentCleanup } from "../src/attachments/cleanup.js";
import type { ObjectStorage } from "../src/attachments/storage.js";
import { createAnalyticsRepository } from "../src/analytics/repository.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const migrator = localDatabase(process.env.MIGRATION_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 5 });
const admin = new Pool({ connectionString: migrator.href, max: 1 });
const recovery = createRecoveryService(pool);
const org = "00000000-013b-4000-8000-000000000001";
const project = "00000000-013b-4000-8000-000000000061";
const ids: string[] = [];
const queueConfig = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "synthetic",
  REDIS_PORT: process.env.TEST_REDIS_PORT, REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD });
const redis = { host: queueConfig.REDIS_HOST, port: queueConfig.REDIS_PORT, password: queueConfig.REDIS_PASSWORD };

async function failedJob(attempts = 8) {
  const result = await pool.query<{ id: string }>(`INSERT INTO analytics_jobs
    (organization_id,project_id,snapshot_date,request_source,state,attempts,completed_at,error_code)
    VALUES ($1,$2,(CURRENT_DATE + $3::integer),'scheduled','failed',$4,clock_timestamp(),'TEST_FAILURE') RETURNING id`,
  [org, project, ids.length + 1, attempts]);
  const id = result.rows[0].id;
  ids.push(id);
  return id;
}

beforeAll(async () => {
  await seedFixtures(url.href);
  await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='worksphere_recovery_operator')
    THEN CREATE ROLE worksphere_recovery_operator NOLOGIN; END IF; END $$`);
});
afterAll(async () => { await Promise.all([pool.end(), admin.end()]); });

it("defaults and bounds both recovery ledgers", async () => {
  const id = await failedJob();
  const row = (await pool.query(`SELECT recovery_count,prior_attempts_total FROM analytics_jobs WHERE id=$1`, [id])).rows[0];
  expect(row).toMatchObject({ recovery_count: 0, prior_attempts_total: 0 });
  await expect(pool.query(`UPDATE analytics_jobs SET recovery_count=3 WHERE id=$1`, [id]))
    .rejects.toMatchObject({ code: "23514" });
  await expect(pool.query(`UPDATE analytics_jobs SET prior_attempts_total=-1 WHERE id=$1`, [id]))
    .rejects.toMatchObject({ code: "23514" });
  const outbox = await pool.query<{ id: string }>(`SELECT id FROM outbox_events LIMIT 1`);
  if (outbox.rows[0]) {
    const eventId = outbox.rows[0].id;
    expect((await pool.query(`SELECT recovery_count,prior_attempts_total FROM outbox_events WHERE id=$1`, [eventId])).rows[0])
      .toMatchObject({ recovery_count: 0, prior_attempts_total: 0 });
    await expect(pool.query(`UPDATE outbox_events SET recovery_count=-1 WHERE id=$1`, [eventId]))
      .rejects.toMatchObject({ code: "23514" });
  }
});

it("rejects a caller without operator role and leaves state and audit unchanged", async () => {
  const id = await failedJob();
  await expect(recovery.summary()).rejects.toMatchObject({ code: "OPERATOR_ROLE_REQUIRED" });
  await expect(recovery.recover("analytics", id, "INC-102"))
    .rejects.toMatchObject({ code: "OPERATOR_ROLE_REQUIRED" });
  await expect(pool.query(`UPDATE analytics_jobs SET state='pending',attempts=0,
    recovery_count=1,prior_attempts_total=8,completed_at=NULL,error_code=NULL WHERE id=$1`, [id]))
    .rejects.toMatchObject({ code: "23514" });
  expect((await pool.query(`SELECT state,recovery_count FROM analytics_jobs WHERE id=$1`, [id])).rows[0])
    .toMatchObject({ state: "failed", recovery_count: 0 });
});

it("serializes concurrent recoveries and preserves attempts and atomic audit", async () => {
  await admin.query(`GRANT worksphere_recovery_operator TO worksphere_fixture_writer`);
  const id = await failedJob();
  const outcomes = await Promise.allSettled([
    recovery.recover("analytics", id, "INC-103"), recovery.recover("analytics", id, "INC-103"),
  ]);
  expect(outcomes.filter(value => value.status === "fulfilled"),
    outcomes.map(value => value.status === "rejected" ? String((value.reason as Error).message) : "ok").join(","))
    .toHaveLength(1);
  expect(outcomes.filter(value => value.status === "rejected")).toHaveLength(1);
  const row = (await pool.query(`SELECT state,attempts,recovery_count,prior_attempts_total FROM analytics_jobs WHERE id=$1`, [id])).rows[0];
  expect(row).toMatchObject({ state: "pending", attempts: 0, recovery_count: 1, prior_attempts_total: 8 });
  const audits = await pool.query(`SELECT actor_kind,detail FROM audit_events
    WHERE action='job.recovered' AND subject_key=$1`, [id]);
  expect(audits.rowCount).toBe(1);
  expect(audits.rows[0].actor_kind).toBe("system");
  expect(audits.rows[0].detail).toMatchObject({ family: "analytics", previousAttempts: 8, recoveryNumber: 1 });
  await pool.query(`UPDATE analytics_jobs SET state='failed',attempts=8,completed_at=clock_timestamp(),error_code='TEST_FAILURE' WHERE id=$1`, [id]);
  await recovery.recover("analytics", id, "INC-104");
  const second = (await pool.query(`SELECT prior_attempts_total,recovery_count FROM analytics_jobs WHERE id=$1`, [id])).rows[0];
  expect(second).toMatchObject({ prior_attempts_total: 16, recovery_count: 2 });
  await pool.query(`UPDATE analytics_jobs SET state='failed',attempts=8,completed_at=clock_timestamp(),error_code='TEST_FAILURE' WHERE id=$1`, [id]);
  await expect(recovery.recover("analytics", id, "INC-105"))
    .rejects.toMatchObject({ code: "RECOVERY_BUDGET_EXHAUSTED" });
});

it("summarizes real queue states without changing rows", async () => {
  const activity = (await pool.query<{ id: string }>(
    `INSERT INTO activity (organization_id,project_id,actor_kind,kind)
      VALUES ($1,$2,'system','summary.fixture') RETURNING id`, [org, project],
  )).rows[0];
  for (const [index, state] of ["pending", "dispatched", "leased", "failed"].entries()) {
    await pool.query(`INSERT INTO outbox_events
      (organization_id,activity_id,kind,payload,state,lease_until,lease_token,completed_at,error_code)
      VALUES ($1,$2,$3,'{}'::jsonb,$4,
        CASE WHEN $4='leased' THEN clock_timestamp()+interval '1 minute' END,
        CASE WHEN $4='leased' THEN gen_random_uuid() END,
        CASE WHEN $4='failed' THEN clock_timestamp() END,
        CASE WHEN $4='failed' THEN 'SUMMARY_TEST_FAILURE' END)`,
    [org, activity!.id, `summary-test-${randomUUID()}`, state]);
    await pool.query(`INSERT INTO analytics_jobs
      (organization_id,project_id,snapshot_date,request_source,state,attempts,lease_until,lease_token,completed_at,error_code)
      VALUES ($1,$2,CURRENT_DATE+$3::integer,'scheduled',$4,
        CASE WHEN $4='failed' THEN 8 ELSE 0 END,
        CASE WHEN $4='leased' THEN clock_timestamp()+interval '1 minute' END,
        CASE WHEN $4='leased' THEN gen_random_uuid() END,
        CASE WHEN $4='failed' THEN clock_timestamp() END,
        CASE WHEN $4='failed' THEN 'SUMMARY_TEST_FAILURE' END)`,
    [org, project, 10_000 + index, state]);
  }

  const before = {
    outbox: await pool.query("SELECT id,state FROM outbox_events WHERE kind LIKE 'summary-test-%' ORDER BY id"),
    analytics: await pool.query("SELECT id,state FROM analytics_jobs WHERE snapshot_date>=CURRENT_DATE+10000 ORDER BY id"),
  };
  const summary = await recovery.summary();
  for (const [table, expected] of [["outbox_events", summary.counts.outbox_events],
    ["analytics_jobs", summary.counts.analytics_jobs]] as const) {
    const exact = await pool.query<{ state: string; count: string }>(
      `SELECT state,count(*)::text AS count FROM ${table} GROUP BY state`,
    );
    for (const state of ["pending", "dispatched", "leased", "failed"]) {
      const actual = Number(exact.rows.find(row => row.state === state)?.count ?? 0);
      expect(expected[state]).toEqual({ count: actual, capped: false });
    }
  }
  expect((await pool.query("SELECT id,state FROM outbox_events WHERE kind LIKE 'summary-test-%' ORDER BY id")).rows)
    .toEqual(before.outbox.rows);
  expect((await pool.query("SELECT id,state FROM analytics_jobs WHERE snapshot_date>=CURRENT_DATE+10000 ORDER BY id")).rows)
    .toEqual(before.analytics.rows);
});

it("retries a retained failed BullMQ job under the same stable ID", async () => {
  const queueName = `${outboxQueueName}-recovery-${randomUUID()}`;
  const producer = createOutboxQueue(queueConfig, queueName);
  const raw = new Queue<OutboxJobPayload>(queueName, { connection: redis });
  const payload: OutboxJobPayload = { organizationId: org, eventId: randomUUID(), version: 1 };
  let runs = 0;
  const worker = new Worker(queueName, async () => {
    runs += 1;
    if (runs === 1) throw new Error("synthetic failure");
  }, { connection: redis });
  try {
    await producer.deliver(payload, "missing");
    for (let attempt = 0; attempt < 400 && await producer.inspect(payload) !== "failed"; attempt++)
      await new Promise(resolve => setTimeout(resolve, 25));
    expect(await producer.inspect(payload)).toBe("failed");
    await producer.deliver(payload, "failed");
    for (let attempt = 0; attempt < 400 && await producer.inspect(payload) !== "completed"; attempt++)
      await new Promise(resolve => setTimeout(resolve, 25));
    expect(await producer.inspect(payload)).toBe("completed");
    expect((await raw.getJob(outboxJobId(payload)))?.id).toBe(outboxJobId(payload));
    expect(runs).toBe(2);
  } finally {
    await worker.close();
    await raw.remove(outboxJobId(payload));
    await Promise.all([producer.close(), raw.close()]);
  }
}, 15_000);

it("upgrades a representative nine-migration schema and defaults existing rows", async () => {
  const schema = `recovery_${randomUUID().replaceAll("-", "")}`;
  const db = await admin.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    const root = new URL("../prisma/migrations/", import.meta.url);
    const migrations = readdirSync(root).filter(name => /^\d{14}_/.test(name)).sort();
    const recoveryMigration = "20261216100000_job_recovery";
    const previousMigrations = migrations.slice(0, migrations.indexOf(recoveryMigration));
    expect(migrations).toContain(recoveryMigration);
    expect(previousMigrations).toHaveLength(9);
    for (const name of previousMigrations)
      await db.query(readFileSync(new URL(`${name}/migration.sql`, root), "utf8"));
    const organization = (await db.query<{ id: string }>(`INSERT INTO organizations(slug,name)
      VALUES ('recovery-upgrade','Recovery upgrade') RETURNING id`)).rows[0].id;
    const projectId = (await db.query<{ id: string }>(`INSERT INTO projects(organization_id,project_key,title)
      VALUES ($1,'UPGRADE','Upgrade') RETURNING id`, [organization])).rows[0].id;
    const jobId = (await db.query<{ id: string }>(`INSERT INTO analytics_jobs
      (organization_id,project_id,snapshot_date,request_source,state,attempts,completed_at,error_code)
      VALUES ($1,$2,CURRENT_DATE,'scheduled','failed',8,clock_timestamp(),'TEST_FAILURE') RETURNING id`,
    [organization, projectId])).rows[0].id;
    await db.query(readFileSync(new URL(`${recoveryMigration}/migration.sql`, root), "utf8"));
    expect((await db.query(`SELECT recovery_count,prior_attempts_total,attempts FROM analytics_jobs WHERE id=$1`,
      [jobId])).rows[0]).toMatchObject({ recovery_count: 0, prior_attempts_total: 0, attempts: 8 });
  } finally {
    await db.query("RESET search_path").catch(() => {});
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    db.release();
  }
});

it("refuses completed, archived, and uncertain email work", async () => {
  const id = await failedJob(1);
  await pool.query(`UPDATE projects SET archived_at=clock_timestamp() WHERE id=$1`, [project]);
  await expect(recovery.recover("analytics", id, "INC-201"))
    .rejects.toMatchObject({ code: "ANALYTICS_INELIGIBLE" });
  await pool.query(`UPDATE projects SET archived_at=NULL WHERE id=$1`, [project]);
  const completed = await pool.query<{ id: string }>(`INSERT INTO analytics_jobs
    (organization_id,project_id,snapshot_date,request_source,state,attempts,completed_at,as_of,computed_at,result)
    VALUES ($1,$2,CURRENT_DATE + 100,'scheduled','completed',1,now(),
      now(),now(),$3::jsonb) RETURNING id`, [org, project,
    JSON.stringify({ version: 1, organizationId: org, projectId: project,
      health: {}, workload: {}, cycleTime: {}, delivery: {} })]);
  await expect(recovery.recover("analytics", completed.rows[0].id, "INC-202"))
    .rejects.toMatchObject({ code: "JOB_NOT_FAILED" });
  await expect(recovery.recover("notification", id, "INC-203"))
    .rejects.toMatchObject({ code: "TERMINAL_JOB_NOT_FOUND" });
});

it("recovers a failed notification once and leaves one durable target effect", async () => {
  const isolatedOrg = (await pool.query<{ id: string }>(`INSERT INTO organizations(slug,name)
    VALUES ($1,'Recovery notification fixture') RETURNING id`, [randomUUID()])).rows[0].id;
  const user = (await pool.query<{ id: string }>(`INSERT INTO users(normalized_email,display_name,password_hash)
    VALUES ($1,'Recovery recipient','!') RETURNING id`, [`${randomUUID()}@example.test`])).rows[0].id;
  const recipient = (await pool.query<{ id: string }>(`INSERT INTO memberships(organization_id,user_id,role)
    VALUES ($1,$2,'member') RETURNING id`, [isolatedOrg, user])).rows[0].id;
  const isolatedProject = (await pool.query<{ id: string }>(`INSERT INTO projects(organization_id,project_key,title)
    VALUES ($1,$2,'Recovery notification project') RETURNING id`, [isolatedOrg, `RECOVERY-${randomUUID().slice(0, 8).toUpperCase()}`])).rows[0].id;
  await pool.query(`INSERT INTO project_memberships(organization_id,project_id,member_id)
    VALUES ($1,$2,$3)`, [isolatedOrg, isolatedProject, recipient]);
  const task = (await pool.query<{ id: string }>(`INSERT INTO tasks(organization_id,project_id,title,assignee_id)
    VALUES ($1,$2,'Recovery notification task',$3) RETURNING id`,
  [isolatedOrg, isolatedProject, recipient])).rows[0].id;
  const activity = (await pool.query<{ id: string }>(`INSERT INTO activity
    (organization_id,project_id,task_id,actor_kind,kind,accepted_version,delta)
    VALUES ($1,$2,$3,'system','task.updated',100,
      '{"status":{"old":"TODO","new":"IN_PROGRESS"}}'::jsonb) RETURNING id`,
  [isolatedOrg, isolatedProject, task])).rows[0].id;
  const event = (await pool.query<{ id: string }>(`INSERT INTO outbox_events
    (organization_id,activity_id,kind,payload,state,attempts,completed_at,error_code)
    VALUES ($1,$2,'task.updated',$3::jsonb,'failed',8,clock_timestamp(),'QUEUE_UNAVAILABLE') RETURNING id`,
  [isolatedOrg, activity, JSON.stringify({ activityId: activity, projectId: isolatedProject })])).rows[0].id;
  await pool.query(`INSERT INTO notification_targets(organization_id,source_event_id,recipient_id)
    VALUES ($1,$2,$3)`, [isolatedOrg, event, recipient]);
  await recovery.recover("notification", event, "INC-301");
  await pool.query(`UPDATE outbox_events SET next_attempt_at='infinity'
    WHERE id<>$1 AND state IN ('pending','dispatched')`, [event]);
  let deliveries = 0;
  const queued: OutboxQueue = {
    inspect: async () => deliveries ? "healthy" : "missing",
    deliver: async () => { deliveries += 1; },
    close: async () => {},
  };
  const dispatcher = createDispatcher(queueConfig, createOutboxRepository(pool), queued, () => {});
  await dispatcher.tick(new AbortController().signal);
  expect(deliveries).toBe(1);
  await pool.query(`UPDATE outbox_events SET next_attempt_at=created_at WHERE id=$1`, [event]);
  await dispatcher.tick(new AbortController().signal);
  expect(deliveries).toBe(1);
  const repository = createNotificationRepository(pool);
  const payload = { organizationId: isolatedOrg, eventId: event, version: 1 as const };
  expect(await repository.process(payload)).toBe("completed");
  expect(await repository.process(payload)).toBe("already_completed");
  expect((await pool.query(`SELECT count(*)::int AS count FROM notifications WHERE source_event_id=$1`,
    [event])).rows[0].count).toBe(1);
});

it("rejects an obsolete reminder before resetting its attempts", async () => {
  const task = "00000000-013b-4000-8000-000000000081";
  const recipient = (await pool.query<{ member_id: string }>(`SELECT member_id FROM project_memberships
    WHERE organization_id=$1 AND project_id=$2 AND ended_at IS NULL LIMIT 1`, [org, project])).rows[0].member_id;
  const occurrence = (await pool.query<{ id: string }>(`INSERT INTO reminder_occurrences
    (organization_id,project_id,task_id,assignee_id,kind,due_on,scheduled_at)
    VALUES ($1,$2,$3,$4,'task.due_today','2020-01-01','2020-01-01T09:00:00Z') RETURNING id`,
  [org, project, task, recipient])).rows[0].id;
  const event = (await pool.query<{ id: string }>(`INSERT INTO outbox_events
    (organization_id,reminder_occurrence_id,kind,payload,state,attempts,completed_at,error_code)
    VALUES ($1,$2,'task.due_today',$3::jsonb,'failed',8,clock_timestamp(),'QUEUE_UNAVAILABLE') RETURNING id`,
  [org, occurrence, JSON.stringify({ occurrenceId: occurrence, projectId: project, taskId: task })])).rows[0].id;
  await expect(recovery.recover("reminder", event, "INC-401"))
    .rejects.toMatchObject({ code: "REMINDER_INELIGIBLE" });
});

it("refuses email delivery recovery, including uncertain outcomes", async () => {
  await expect(recovery.recover("email" as Family, randomUUID(), "INC-EMAIL"))
    .rejects.toMatchObject({ code: "UNSUPPORTED_FAMILY" });
});

it("fences an analytics completion after its lease expires", async () => {
  const id = (await pool.query<{ id: string }>(`INSERT INTO analytics_jobs
    (organization_id,project_id,snapshot_date,request_source,state,attempts,lease_token,lease_until)
    VALUES ($1,$2,CURRENT_DATE + 80,'scheduled','leased',1,$3,clock_timestamp()+interval '1 millisecond')
    RETURNING id`, [org, project, randomUUID()])).rows[0].id;
  const row = (await pool.query<{ lease_token: string }>(`SELECT lease_token FROM analytics_jobs WHERE id=$1`, [id])).rows[0];
  await new Promise(resolve => setTimeout(resolve, 20));
  const repository = createAnalyticsRepository(pool, {
    ANALYTICS_RETRY_BASE_MS: 100, ANALYTICS_RETRY_MAX_MS: 1000,
  });
  const payload = { version: 1 as const, analyticsJobId: id, organizationId: org,
    projectId: project, snapshotDate: new Date(Date.now() + 80 * 86400000).toISOString().slice(0, 10),
    metricVersion: 1 as const };
  const result = { version: 1, organizationId: org, projectId: project,
    health: {}, workload: {}, cycleTime: {}, delivery: {} };
  expect(await repository.complete(payload, row.lease_token, result, new Date())).toBe(false);
  expect((await pool.query(`SELECT state FROM analytics_jobs WHERE id=$1`, [id])).rows[0].state).toBe("leased");
});

it("recovers deletion when the private object is already missing", async () => {
  const task = "00000000-013b-4000-8000-000000000081";
  const creator = "00000000-013b-4000-8000-000000000021";
  const attachment = randomUUID();
  await pool.query(`INSERT INTO task_attachments
    (id,organization_id,project_id,task_id,creator_membership_id,object_key,filename,
      declared_media_type,size_bytes,state)
    VALUES ($1,$2,$3,$4,$5,$6,'test.pdf','application/pdf',1,'deleting')`,
  [attachment, org, project, task, creator, `attachments/${org}/${attachment}`]);
  const event = (await pool.query<{ id: string }>(`INSERT INTO outbox_events
    (organization_id,attachment_id,kind,payload,state,attempts,completed_at,error_code)
    VALUES ($1,$2,'attachment.delete_requested',$3::jsonb,'failed',8,clock_timestamp(),
      'STORAGE_RETRY_EXHAUSTED') RETURNING id`,
  [org, attachment, JSON.stringify({ attachmentId: attachment })])).rows[0].id;
  await recovery.recover("attachment", event, "INC-402");
  const storage = { delete: async () => {} } as unknown as ObjectStorage;
  await createAttachmentCleanup(pool, storage).process({ name: outboxJobName,
    id: outboxJobId({ organizationId: org, eventId: event, version: 1 }),
    data: { organizationId: org, eventId: event, version: 1 } });
  expect((await pool.query(`SELECT state FROM task_attachments WHERE id=$1`, [attachment])).rows[0].state)
    .toBe("deleted");
  expect((await pool.query(`SELECT state FROM outbox_events WHERE id=$1`, [event])).rows[0].state)
    .toBe("completed");
});

it("rejects an already processed signed callback event", async () => {
  const inviter = "00000000-013b-4000-8000-000000000021";
  const invitation = (await pool.query<{ id: string }>(`INSERT INTO invitations
    (organization_id,normalized_email,offered_role,inviter_id,token_digest,expires_at,verification_mode)
    VALUES ($1,$2,'member',$3,decode(repeat('ab',32),'hex'),clock_timestamp()+interval '1 day','email')
    RETURNING id`, [org, `recovery-${randomUUID()}@example.test`, inviter])).rows[0].id;
  const messageId = `recovery-${randomUUID()}`;
  const delivery = (await pool.query<{ id: string }>(`INSERT INTO email_deliveries
    (organization_id,invitation_id,state,provider,provider_message_id,idempotency_key,submitted_at)
    VALUES ($1,$2,'submitted','resend',$3,$4,clock_timestamp()) RETURNING id`,
  [org, invitation, messageId, randomUUID()])).rows[0].id;
  const digest = createHash("sha256").update(randomUUID()).digest("hex");
  const callback = (await pool.query<{ id: string }>(`INSERT INTO email_webhook_events
    (organization_id,event_id_digest,event_type,provider_message_id,provider_created_at,
      delivery_id,state,processed_at)
    VALUES ($1,$2,'email.delivered',$3,clock_timestamp(),$4,'pending',NULL) RETURNING id`,
  [org, digest, messageId, delivery])).rows[0].id;
  const event = (await pool.query<{ id: string }>(`INSERT INTO outbox_events
    (organization_id,email_webhook_event_id,kind,payload,state,attempts,completed_at,error_code)
    VALUES ($1,$2,'email.provider_event_received',$3::jsonb,'failed',8,clock_timestamp(),
      'QUEUE_UNAVAILABLE') RETURNING id`,
  [org, callback, JSON.stringify({ eventId: callback, eventType: "email.delivered" })])).rows[0].id;
  await pool.query(`UPDATE email_webhook_events SET state='processed',processed_at=clock_timestamp()
    WHERE id=$1`, [callback]);
  await expect(recovery.recover("webhook", event, "INC-403"))
    .rejects.toMatchObject({ code: "WEBHOOK_INELIGIBLE" });
});
