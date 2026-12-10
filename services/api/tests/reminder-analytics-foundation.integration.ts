import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 4 });
const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1), otherOrg = id(2), project = id(61), otherProject = id(62);
const task = id(81), assignee = id(21), otherAssignee = id(22), activity = id(91);
const due = "2027-01-15", scheduled = "2027-01-15T09:00:00.000Z";
let db: PoolClient;

const occurrenceSql = `INSERT INTO reminder_occurrences
  (organization_id,project_id,task_id,assignee_id,kind,due_on,scheduled_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`;
const occurrenceValues = [org, project, task, assignee, "task.due_today", due, scheduled];
const jobSql = `INSERT INTO analytics_jobs
  (organization_id,project_id,snapshot_date,request_source,requested_by_id)
  VALUES ($1,$2,$3,$4,$5) RETURNING *`;

async function rejected(sql: string, values: unknown[], code: string) {
  await db.query("SAVEPOINT expected_failure");
  await expect(db.query(sql, values)).rejects.toMatchObject({ code });
  await db.query("ROLLBACK TO SAVEPOINT expected_failure");
}
async function occurrence(values: unknown[] = occurrenceValues) {
  return (await db.query(occurrenceSql, values)).rows[0] as { id: string };
}
async function reminderEvent(occurrenceId: string, kind = "task.due_today") {
  return (await db.query(`INSERT INTO outbox_events(organization_id,reminder_occurrence_id,kind,payload)
    VALUES ($1,$2,$3,'{}') RETURNING id`, [org, occurrenceId, kind])).rows[0] as { id: string };
}
async function job(values: unknown[] = [org, project, due, "scheduled", null]) {
  return (await db.query(jobSql, values)).rows[0] as { id: string };
}

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
beforeEach(async () => { db = await pool.connect(); await db.query("BEGIN"); });
afterEach(async () => { try { await db.query("ROLLBACK"); } finally { db.release(); } });
afterAll(async () => { await pool.end(); });

it("stores a UTC reminder occurrence and rejects duplicate and concurrent keys", async () => {
  const row = await occurrence();
  expect(row.id).toBeTruthy();
  await rejected(occurrenceSql, occurrenceValues, "23505");
});

it("serializes two scheduler-like inserts through the occurrence unique key", async () => {
  const freshTask = randomUUID();
  await pool.query(`INSERT INTO tasks(id,organization_id,project_id,title,assignee_id)
    VALUES ($1,$2,$3,'Concurrent reminder fixture',$4)`, [freshTask, org, project, assignee]);
  const first = await pool.connect(), second = await pool.connect();
  try {
    await first.query("BEGIN");
    await second.query("BEGIN");
    const values = [org, project, freshTask, assignee, "task.due_today", due, scheduled];
    await first.query(occurrenceSql, values);
    const competing = second.query(occurrenceSql, values).then(() => null, (error: unknown) => error);
    await first.query("COMMIT");
    expect(await competing).toMatchObject({ code: "23505" });
    await second.query("ROLLBACK");
    expect((await pool.query("SELECT count(*)::int AS n FROM reminder_occurrences WHERE task_id=$1", [freshTask])).rows[0].n).toBe(1);
  } finally {
    await first.query("ROLLBACK").catch(() => {});
    await second.query("ROLLBACK").catch(() => {});
    first.release();
    second.release();
  }
});

it("enforces reminder scope, kind, schedule, and immutable history after task edits", async () => {
  await rejected(occurrenceSql, [otherOrg, otherProject, task, otherAssignee, "task.due_today", due, scheduled], "23503");
  await rejected(occurrenceSql, [org, otherProject, task, assignee, "task.due_today", due, scheduled], "23503");
  await rejected(occurrenceSql, [org, project, task, assignee, "task.weekly", due, scheduled], "23514");
  await rejected(occurrenceSql, [org, project, task, assignee, "task.due_today", due, "2027-01-15T10:00:00Z"], "23514");
  const row = await occurrence();
  await db.query("UPDATE tasks SET due_on='2027-02-01',assignee_id=NULL WHERE id=$1", [task]);
  expect((await db.query("SELECT due_on::text AS due_on,assignee_id FROM reminder_occurrences WHERE id=$1", [row.id])).rows[0])
    .toMatchObject({ due_on: due, assignee_id: assignee });
  await rejected("UPDATE reminder_occurrences SET due_on='2027-02-01' WHERE id=$1", [row.id], "23514");
  await rejected("DELETE FROM reminder_occurrences WHERE id=$1", [row.id], "42501");
});

it("allows an activity-free reminder event, target and matching notification", async () => {
  const row = await occurrence();
  const event = await reminderEvent(row.id);
  await db.query("INSERT INTO notification_targets(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)", [org, event.id, assignee]);
  const notification = await db.query(`INSERT INTO notifications(organization_id,source_event_id,recipient_id,kind)
    VALUES ($1,$2,$3,'task.due_today') RETURNING id`, [org, event.id, assignee]);
  await db.query("UPDATE notifications SET read_at=now(),dismissed_at=now() WHERE id=$1", [notification.rows[0].id]);
  expect((await db.query("SELECT read_at,dismissed_at FROM notifications WHERE id=$1", [notification.rows[0].id])).rows[0])
    .toMatchObject({ read_at: expect.any(Date), dismissed_at: expect.any(Date) });
  await rejected(`INSERT INTO notifications(organization_id,source_event_id,recipient_id,kind)
    VALUES ($1,$2,$3,'task.due_today')`, [org, event.id, assignee], "23505");
  await rejected("UPDATE outbox_events SET reminder_occurrence_id=$1 WHERE id=$2", [randomUUID(), event.id], "23514");
  await rejected("UPDATE notifications SET kind='task.overdue' WHERE id=$1", [notification.rows[0].id], "23514");
});

it("rejects missing, contradictory, duplicate and cross-tenant reminder sources", async () => {
  const row = await occurrence();
  await rejected("INSERT INTO outbox_events(organization_id,kind) VALUES ($1,'task.due_today')", [org], "23514");
  await rejected(`INSERT INTO outbox_events(organization_id,activity_id,reminder_occurrence_id,kind)
    VALUES ($1,$2,$3,'task.due_today')`, [org, activity, row.id], "23514");
  await rejected(`INSERT INTO outbox_events(organization_id,reminder_occurrence_id,kind)
    VALUES ($1,$2,'task.overdue')`, [org, row.id], "23514");
  await rejected(`INSERT INTO outbox_events(organization_id,reminder_occurrence_id,kind)
    VALUES ($1,$2,'task.due_today')`, [otherOrg, row.id], "23514");
  const event = await reminderEvent(row.id);
  await rejected(`INSERT INTO outbox_events(organization_id,reminder_occurrence_id,kind)
    VALUES ($1,$2,'task.due_today')`, [org, row.id], "23505");
  await db.query("INSERT INTO notification_targets(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)", [org, event.id, assignee]);
  await rejected(`INSERT INTO notifications(organization_id,source_event_id,recipient_id,kind)
    VALUES ($1,$2,$3,'task.overdue')`, [org, event.id, assignee], "23514");
});

it("rolls back occurrence, event and target together", async () => {
  await db.query("SAVEPOINT reminder_bundle");
  const row = await occurrence();
  const event = await reminderEvent(row.id);
  await db.query("INSERT INTO notification_targets(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)", [org, event.id, assignee]);
  await db.query("ROLLBACK TO SAVEPOINT reminder_bundle");
  expect((await db.query("SELECT count(*)::int AS n FROM reminder_occurrences WHERE id=$1", [row.id])).rows[0].n).toBe(0);
  expect((await db.query("SELECT count(*)::int AS n FROM outbox_events WHERE id=$1", [event.id])).rows[0].n).toBe(0);
});

it("keeps historical task outbox and status notification behavior", async () => {
  expect((await db.query("SELECT activity_id,reminder_occurrence_id FROM outbox_events WHERE organization_id=$1 AND activity_id=$2", [org, activity])).rows[0])
    .toMatchObject({ activity_id: activity, reminder_occurrence_id: null });
  const event = await db.query(`INSERT INTO outbox_events(organization_id,activity_id,kind,payload)
    VALUES ($1,$2,'task.updated','{}') RETURNING id`, [org, activity]);
  await db.query("INSERT INTO notification_targets(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)", [org, event.rows[0].id, assignee]);
  await db.query("INSERT INTO notifications(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)", [org, event.rows[0].id, assignee]);
});

it("stores one scheduled or manual analytics identity per project and UTC day", async () => {
  const row = await job();
  expect(row.id).toBeTruthy();
  await rejected(jobSql, [org, project, due, "manual", assignee], "23505");
  await rejected(jobSql, [org, project, due, "manual", null], "23514");
  await rejected(jobSql, [org, otherProject, due, "scheduled", null], "23503");
  await rejected(jobSql, [org, project, "2027-01-16", "manual", otherAssignee], "23503");
  await job([org, project, "2027-01-16", "manual", assignee]);
  await rejected("UPDATE analytics_jobs SET snapshot_date='2027-01-17' WHERE id=$1", [row.id], "23514");
});

it("serializes concurrent scheduled and manual requests for one analytics identity", async () => {
  const freshProject = randomUUID();
  await pool.query("INSERT INTO projects(id,organization_id,project_key,title) VALUES ($1,$2,$3,'Analytics race')",
    [freshProject, org, `ANALYTICS${randomUUID().slice(0, 8).toUpperCase()}`]);
  const first = await pool.connect(), second = await pool.connect();
  try {
    await first.query("BEGIN");
    await second.query("BEGIN");
    await first.query(jobSql, [org, freshProject, due, "scheduled", null]);
    const competing = second.query(jobSql, [org, freshProject, due, "manual", assignee])
      .then(() => null, (error: unknown) => error);
    await first.query("COMMIT");
    expect(await competing).toMatchObject({ code: "23505" });
    await second.query("ROLLBACK");
    expect((await pool.query("SELECT count(*)::int AS n FROM analytics_jobs WHERE project_id=$1", [freshProject])).rows[0].n).toBe(1);
  } finally {
    await first.query("ROLLBACK").catch(() => {});
    await second.query("ROLLBACK").catch(() => {});
    first.release();
    second.release();
  }
});

it("enforces analytics leases, attempt budget, result shape and terminal history", async () => {
  const row = await job();
  await rejected("UPDATE analytics_jobs SET state='leased' WHERE id=$1", [row.id], "23514");
  await rejected("UPDATE analytics_jobs SET attempts=9 WHERE id=$1", [row.id], "23514");
  await rejected("UPDATE analytics_jobs SET state='unexpected' WHERE id=$1", [row.id], "23514");
  await rejected("UPDATE analytics_jobs SET state='completed',completed_at=now() WHERE id=$1", [row.id], "23514");
  const lease = randomUUID();
  await db.query("UPDATE analytics_jobs SET state='leased',attempts=1,lease_token=$2,lease_until=now()+interval '1 minute' WHERE id=$1", [row.id, lease]);
  await rejected("UPDATE analytics_jobs SET lease_token=$2 WHERE id=$1", [row.id, randomUUID()], "23514");
  const result = { version: 1, organizationId: org, projectId: project,
    health: {}, workload: {}, cycleTime: {}, delivery: {} };
  await rejected(`UPDATE analytics_jobs SET state='completed',lease_token=NULL,lease_until=NULL,
    completed_at=now(),as_of=now(),computed_at=now(),result=$2 WHERE id=$1`, [row.id, { ...result, projectId: otherProject }], "23514");
  await db.query(`UPDATE analytics_jobs SET state='completed',lease_token=NULL,lease_until=NULL,
    completed_at=now(),as_of=now(),computed_at=now(),result=$2 WHERE id=$1`, [row.id, result]);
  expect((await db.query("SELECT result,as_of,computed_at FROM analytics_jobs WHERE id=$1", [row.id])).rows[0])
    .toMatchObject({ result, as_of: expect.any(Date), computed_at: expect.any(Date) });
  await rejected("UPDATE analytics_jobs SET result='{}' WHERE id=$1", [row.id], "23514");
  await rejected("DELETE FROM analytics_jobs WHERE id=$1", [row.id], "42501");
});

it("preserves least-privilege writer permissions for new tables", async () => {
  const rows = (await db.query(`SELECT
    has_table_privilege(current_user,'reminder_occurrences','SELECT,INSERT,UPDATE') AS reminders_write,
    has_table_privilege(current_user,'analytics_jobs','SELECT,INSERT,UPDATE') AS analytics_write,
    has_table_privilege(current_user,'reminder_occurrences','DELETE') AS reminders_delete,
    has_table_privilege(current_user,'analytics_jobs','DELETE') AS analytics_delete`)).rows[0];
  expect(rows).toEqual({ reminders_write: true, analytics_write: true, reminders_delete: false, analytics_delete: false });
});

it("installs the durable constraints, claim indexes and history triggers", async () => {
  const constraints = await db.query(`SELECT conname FROM pg_constraint
    WHERE conname IN ('reminder_occurrences_schedule','reminder_occurrences_task_fkey',
      'outbox_events_source','outbox_events_reminder_occurrence_fkey','notifications_kind',
      'analytics_jobs_identity_key','analytics_jobs_lifecycle','analytics_jobs_result')`);
  expect(constraints.rows).toHaveLength(8);
  const indexes = await db.query(`SELECT indexname FROM pg_indexes WHERE indexname IN (
    'reminder_occurrences_scheduled_at_id_idx','outbox_events_reminder_occurrence_kind_key',
    'analytics_jobs_due_idx','analytics_jobs_expiring_leases_idx',
    'analytics_jobs_organization_id_project_id_snapshot_date_id_idx')`);
  expect(indexes.rows).toHaveLength(5);
  const triggers = await db.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN (
    'reminder_occurrences_immutable','reminder_occurrences_preserve_identity',
    'outbox_events_reminder_source','notifications_source_kind',
    'analytics_jobs_protect','analytics_jobs_preserve_identity')`);
  expect(triggers.rows).toHaveLength(6);
});
