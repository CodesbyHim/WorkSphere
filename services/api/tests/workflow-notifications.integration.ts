import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 3 });
const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1), foreignOrg = id(2), project = id(61), foreignProject = id(62);
const recipient = id(21), otherRecipient = id(23), foreignRecipient = id(24), event = id(92);
let db: PoolClient;

const targetSql = "INSERT INTO notification_targets(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3)";
const notificationSql = "INSERT INTO notifications(organization_id,source_event_id,recipient_id) VALUES ($1,$2,$3) RETURNING id";
const key = [org, event, recipient];
const where = "organization_id=$1 AND source_event_id=$2 AND recipient_id=$3";
const ruleSql = `INSERT INTO workflow_rules(organization_id,project_id,from_status,to_status,recipient_policy)
  VALUES ($1,$2,$3,$4,$5) RETURNING *`;
async function rejected(sql: string, params: unknown[], code: string, constraint?: string) {
  await db.query("SAVEPOINT expected_failure");
  await expect(db.query(sql, params)).rejects.toMatchObject({ code, ...(constraint ? { constraint } : {}) });
  await db.query("ROLLBACK TO SAVEPOINT expected_failure");
}
async function rule() { return (await db.query(ruleSql, [org, project, "TODO", "DONE", "assignee"])).rows[0]; }
async function target() { await db.query(targetSql, key); }
async function notification() { await target(); return (await db.query(notificationSql, key)).rows[0].id as string; }

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
beforeEach(async () => { db = await pool.connect(); await db.query("BEGIN"); });
afterEach(async () => { try { await db.query("ROLLBACK"); } finally { db.release(); } });
afterAll(async () => { await pool.end(); });

it("creates a project rule and updates its timestamp when disabled", async () => {
  const row = await rule();
  expect(row).toMatchObject({ organization_id: org, project_id: project, enabled: true, recipient_policy: "assignee" });
  const updated = (await db.query("UPDATE workflow_rules SET enabled=false WHERE id=$1 RETURNING *", [row.id])).rows[0];
  expect(updated.enabled).toBe(false);
  expect(updated.created_at).toEqual(row.created_at);
  expect(updated.updated_at.getTime()).toBeGreaterThanOrEqual(row.updated_at.getTime());
});
it("rejects duplicate rules even when disabled", async () => {
  const row = await rule();
  await db.query("UPDATE workflow_rules SET enabled=false WHERE id=$1", [row.id]);
  await rejected(ruleSql, [org, project, "TODO", "DONE", "assignee"], "23505", "workflow_rules_transition_policy_key");
});
it.each([
  ["same status", org, project, "TODO", "TODO", "assignee", "23514", "workflow_rules_distinct_status"],
  ["unsupported policy", org, project, "TODO", "DONE", "all", "23514", "workflow_rules_recipient_policy"],
  ["foreign project", org, foreignProject, "TODO", "DONE", "assignee", "23503", "workflow_rules_project_fkey"],
  ["invalid status", org, project, "UNKNOWN", "DONE", "assignee", "22P02", undefined],
])("rejects rule %s", async (_label, organization, scope, from, to, policy, code, constraint) => {
  await rejected(ruleSql, [organization, scope, from, to, policy], code as string, constraint);
});
it("preserves rule identity and scope", async () => {
  const row = await rule();
  for (const [column, value] of [["id", randomUUID()], ["organization_id", foreignOrg], ["project_id", foreignProject], ["created_at", new Date(0)]]) {
    await rejected(`UPDATE workflow_rules SET ${column}=$1 WHERE id=$2`, [value, row.id], "23514");
  }
});
it("creates a pending durable target with an unset outcome time", async () => {
  await target();
  expect((await db.query(`SELECT * FROM notification_targets WHERE ${where}`, key)).rows[0])
    .toMatchObject({ organization_id: org, source_event_id: event, recipient_id: recipient, state: "pending", processed_at: null });
});
it("rejects duplicate targets", async () => {
  await target();
  await rejected(targetSql, key, "23505", "notification_targets_pkey");
});
it("rejects a foreign source event", async () => {
  await rejected(targetSql, [foreignOrg, event, foreignRecipient], "23503", "notification_targets_event_fkey");
});
it("rejects a foreign recipient", async () => {
  await rejected(targetSql, [org, event, foreignRecipient], "23503", "notification_targets_recipient_fkey");
});
it.each([
  ["unknown", null], ["pending", new Date()], ["created", null], ["suppressed", null], ["created", new Date(0)],
])("rejects inconsistent target state/time %s %s", async (state, time) => {
  await rejected(`INSERT INTO notification_targets(organization_id,source_event_id,recipient_id,state,processed_at)
    VALUES ($1,$2,$3,$4,$5)`, [...key, state, time], "23514");
});
it("protects every immutable target identity field", async () => {
  await target();
  for (const [column, value] of [["organization_id", foreignOrg], ["source_event_id", randomUUID()], ["recipient_id", otherRecipient], ["created_at", new Date(0)]]) {
    await rejected(`UPDATE notification_targets SET ${column}=$4 WHERE ${where}`, [...key, value], "23514");
  }
});
it.each(["created", "suppressed"])("allows pending -> %s once and freezes terminal outcomes on replay", async state => {
  await target();
  await db.query(`UPDATE notification_targets SET state=$4,processed_at=created_at WHERE ${where}`, [...key, state]);
  // An identical replay is harmless; neither a terminal reversal nor a revised decision time is accepted.
  await db.query(`UPDATE notification_targets SET state=state,processed_at=processed_at WHERE ${where}`, key);
  await rejected(`UPDATE notification_targets SET state='pending',processed_at=NULL WHERE ${where}`, key, "23514");
  await rejected(`UPDATE notification_targets SET state=$4 WHERE ${where}`, [...key, state === "created" ? "suppressed" : "created"], "23514");
  await rejected(`UPDATE notification_targets SET processed_at=processed_at+interval '1 second' WHERE ${where}`, key, "23514");
});
it("creates a notification through the exact scoped target and rejects duplicates", async () => {
  const notificationId = await notification();
  expect((await db.query("SELECT * FROM notifications WHERE id=$1", [notificationId])).rows[0])
    .toMatchObject({ kind: "task.status_changed", read_at: null, dismissed_at: null });
  await rejected(notificationSql, key, "23505", "notifications_event_recipient_key");
});
it.each([
  ["organization", foreignOrg, event, recipient],
  ["event", org, randomUUID(), recipient],
  ["recipient", org, event, otherRecipient],
])("rejects a notification with a mismatched target %s", async (_label, organization, source, member) => {
  await target();
  // The foreign organization exists, but no matching composite target exists.
  await rejected(notificationSql, [organization, source, member], "23503", "notifications_target_fkey");
});
it("protects notification identity and minimal content reference", async () => {
  const notificationId = await notification();
  for (const [column, value] of [["id", randomUUID()], ["organization_id", foreignOrg], ["source_event_id", randomUUID()], ["recipient_id", otherRecipient], ["kind", "other"], ["created_at", new Date(0)]]) {
    await rejected(`UPDATE notifications SET ${column}=$1 WHERE id=$2`, [value, notificationId], "23514");
  }
});
it("rejects mixing existing event and recipient identities from different targets", async () => {
  const source = randomUUID();
  await db.query("INSERT INTO outbox_events(id,organization_id,activity_id,kind) VALUES ($1,$2,$3,'test.mismatch')", [source, org, id(91)]);
  await target();
  await db.query(targetSql, [org, source, otherRecipient]);
  await rejected(notificationSql, [org, source, recipient], "23503", "notifications_target_fkey");
  await rejected(notificationSql, [org, event, otherRecipient], "23503", "notifications_target_fkey");
});
it("rejects unsupported notification types and backwards timestamps", async () => {
  await target();
  await rejected("INSERT INTO notifications(organization_id,source_event_id,recipient_id,kind) VALUES ($1,$2,$3,'email')", key, "23514", "notifications_kind");
  for (const column of ["read_at", "dismissed_at"]) {
    await rejected(`INSERT INTO notifications(organization_id,source_event_id,recipient_id,${column}) VALUES ($1,$2,$3,'1970-01-01')`, key, "23514", "notifications_times");
  }
});
it.each(["read_at", "dismissed_at"])("sets %s independently and preserves deduplication", async column => {
  const notificationId = await notification();
  const other = column === "read_at" ? "dismissed_at" : "read_at";
  await db.query(`UPDATE notifications SET ${column}=created_at WHERE id=$1`, [notificationId]);
  const row = (await db.query("SELECT * FROM notifications WHERE id=$1", [notificationId])).rows[0];
  expect(row[column]).toEqual(row.created_at);
  expect(row[other]).toBeNull();
  await rejected(notificationSql, key, "23505");
  await rejected(targetSql, key, "23505");
  await db.query(`UPDATE notifications SET ${other}=created_at+interval '1 second' WHERE id=$1`, [notificationId]);
});
it("retains history after rule deletion and membership or project grant revocation", async () => {
  const row = await rule();
  const notificationId = await notification();
  await db.query("UPDATE workflow_rules SET enabled=false WHERE id=$1", [row.id]);
  await db.query("DELETE FROM workflow_rules WHERE id=$1", [row.id]);
  await db.query("UPDATE memberships SET removed_at=now() WHERE id=$1", [recipient]);
  await db.query("UPDATE project_memberships SET ended_at=now() WHERE organization_id=$1 AND member_id=$2", [org, recipient]);
  expect((await db.query("SELECT id FROM notifications WHERE id=$1", [notificationId])).rowCount).toBe(1);
  expect((await db.query(`SELECT state FROM notification_targets WHERE ${where}`, key)).rows[0].state).toBe("pending");
});
it("rolls back notification insertion and target outcome together on a constraint failure", async () => {
  await target();
  await db.query("SAVEPOINT processing_transaction");
  await db.query(notificationSql, key);
  await db.query(`UPDATE notification_targets SET state='created',processed_at=created_at WHERE ${where}`, key);
  await expect(db.query(notificationSql, key)).rejects.toMatchObject({ code: "23505" });
  await db.query("ROLLBACK TO SAVEPOINT processing_transaction");
  expect((await db.query(`SELECT * FROM notifications WHERE ${where}`, key)).rowCount).toBe(0);
  expect((await db.query(`SELECT state,processed_at FROM notification_targets WHERE ${where}`, key)).rows[0])
    .toEqual({ state: "pending", processed_at: null });
});
it.each(["notification_targets", "notifications"])("concurrent duplicate inserts leave one durable %s record", async table => {
  // Separate committed event per race; persistent only within the disposable cluster.
  const source = randomUUID(), activity = randomUUID();
  await pool.query("INSERT INTO activity(id,organization_id,project_id,actor_kind,kind) VALUES ($1,$2,$3,'system','test.race')", [activity, org, project]);
  await pool.query("INSERT INTO outbox_events(id,organization_id,activity_id,kind) VALUES ($1,$2,$3,'test.race')", [source, org, activity]);
  const raceKey = [org, source, recipient];
  if (table === "notifications") await pool.query(targetSql, raceKey);
  const sql = table === "notifications" ? notificationSql : targetSql;
  const results = await Promise.allSettled([pool.query(sql, raceKey), pool.query(sql, raceKey)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const failure = results.find(result => result.status === "rejected");
  expect(failure?.status === "rejected" && failure.reason).toMatchObject({ code: "23505" });
  expect((await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE ${where}`, raceKey)).rows[0].count).toBe(1);
});
