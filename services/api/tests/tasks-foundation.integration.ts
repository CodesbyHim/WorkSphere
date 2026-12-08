import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 2 });
let db: PoolClient;
const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const cobalt = id(1), willow = id(2), cobaltOwner = id(21), cobaltAuditor = id(25);
const cobaltProject = id(61), willowProject = id(62), milestone = id(71), root = id(81), child = id(83), activity = id(91);

async function rejected(sql: string, params: unknown[], code: string) {
  await db.query("SAVEPOINT expected_failure");
  await expect(db.query(sql, params)).rejects.toMatchObject({ code });
  await db.query("ROLLBACK TO SAVEPOINT expected_failure");
}
async function rejectedDeferred(sql: string, params: unknown[], code: string) {
  await db.query("SAVEPOINT expected_deferred_failure");
  await db.query(sql, params);
  await expect(db.query("SET CONSTRAINTS tasks_one_subtask_level IMMEDIATE")).rejects.toMatchObject({ code });
  await db.query("ROLLBACK TO SAVEPOINT expected_deferred_failure");
}

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
  await seedFixtures(url.href);
});
beforeEach(async () => { db = await pool.connect(); await db.query("BEGIN"); });
afterEach(async () => { try { await db.query("ROLLBACK"); } finally { db.release(); } });
afterAll(async () => { await pool.end(); });

it("seeds milestones, root and one-level subtasks, activity and durable outbox idempotently", async () => {
  expect((await db.query("SELECT count(*)::int AS count FROM milestones WHERE id IN ($1,$2)", [milestone, id(72)])).rows[0].count).toBe(2);
  expect((await db.query("SELECT count(*)::int AS count FROM tasks WHERE id IN ($1,$2,$3)", [root, id(82), child])).rows[0].count).toBe(3);
  expect((await db.query("SELECT parent_id, status, priority, version FROM tasks WHERE id=$1", [child])).rows[0])
    .toEqual({ parent_id: root, status: "TODO", priority: "MEDIUM", version: 1 });
  expect((await db.query("SELECT count(*)::int AS count FROM activity WHERE id=$1", [activity])).rows[0].count).toBe(1);
  expect((await db.query("SELECT count(*)::int AS count FROM outbox_events WHERE activity_id=$1", [activity])).rows[0].count).toBe(1);
});

it("rejects cross-tenant and cross-project milestone and parent links", async () => {
  await rejected("INSERT INTO tasks(organization_id,project_id,title,milestone_id) VALUES ($1,$2,'x',$3)", [willow, willowProject, milestone], "23503");
  const otherProject = randomUUID(), otherMilestone = randomUUID(), otherTask = randomUUID();
  await db.query("INSERT INTO projects(id,organization_id,project_key,title) VALUES ($1,$2,'SECOND','Second')", [otherProject, cobalt]);
  await db.query("INSERT INTO milestones(id,organization_id,project_id,title) VALUES ($1,$2,$3,'Other')", [otherMilestone, cobalt, otherProject]);
  await db.query("INSERT INTO tasks(id,organization_id,project_id,title) VALUES ($1,$2,$3,'Other')", [otherTask, cobalt, otherProject]);
  await rejected("INSERT INTO tasks(organization_id,project_id,title,milestone_id) VALUES ($1,$2,'x',$3)", [cobalt, cobaltProject, otherMilestone], "23503");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,parent_id) VALUES ($1,$2,'x',$3)", [cobalt, cobaltProject, otherTask], "23503");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,parent_id) VALUES ($1,$2,'x',$3)", [willow, willowProject, root], "23503");
});

it("preserves milestone identity and project ownership", async () => {
  await rejected("UPDATE milestones SET project_id=$1 WHERE id=$2", [willowProject, milestone], "23514");
});

it("requires a scoped, active and eligible assignee", async () => {
  await rejected("INSERT INTO tasks(organization_id,project_id,title,assignee_id) VALUES ($1,$2,'x',$3)", [willow, willowProject, cobaltOwner], "23514");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,assignee_id) VALUES ($1,$2,'x',$3)", [cobalt, cobaltProject, cobaltAuditor], "23514");
  await db.query("INSERT INTO project_memberships(organization_id,project_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltProject, cobaltAuditor]);
  await rejected("INSERT INTO tasks(organization_id,project_id,title,assignee_id) VALUES ($1,$2,'x',$3)", [cobalt, cobaltProject, cobaltAuditor], "23514");
  await db.query("UPDATE project_memberships SET ended_at=now() WHERE organization_id=$1 AND project_id=$2 AND member_id=$3", [cobalt, cobaltProject, cobaltOwner]);
  await rejected("INSERT INTO tasks(organization_id,project_id,title,assignee_id) VALUES ($1,$2,'x',$3)", [cobalt, cobaltProject, cobaltOwner], "23514");
});

it("enforces status, priority, completion, title and positive version", async () => {
  await rejected("INSERT INTO tasks(organization_id,project_id,title,status) VALUES ($1,$2,'x','INVALID')", [cobalt, cobaltProject], "22P02");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,priority) VALUES ($1,$2,'x','INVALID')", [cobalt, cobaltProject], "22P02");
  await rejected("INSERT INTO tasks(organization_id,project_id,title) VALUES ($1,$2,'  ')", [cobalt, cobaltProject], "23514");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,version) VALUES ($1,$2,'x',0)", [cobalt, cobaltProject], "23514");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,status) VALUES ($1,$2,'x','DONE')", [cobalt, cobaltProject], "23514");
  await rejected("INSERT INTO tasks(organization_id,project_id,title,completed_at) VALUES ($1,$2,'x',now())", [cobalt, cobaltProject], "23514");
  await db.query("INSERT INTO tasks(organization_id,project_id,title,status,priority,completed_at) VALUES ($1,$2,'Done','DONE','URGENT',now())", [cobalt, cobaltProject]);
});

it("preserves task identity and forbids reparenting and second-level descendants", async () => {
  await rejected("UPDATE tasks SET parent_id=NULL WHERE id=$1", [child], "23514");
  await rejected("UPDATE tasks SET project_id=$1 WHERE id=$2", [willowProject, root], "23514");
  await rejected("INSERT INTO tasks(id,organization_id,project_id,title,parent_id) VALUES ($1,$2,$3,'Self',$1)", [randomUUID(), cobalt, cobaltProject], "23514");
  await rejectedDeferred("INSERT INTO tasks(organization_id,project_id,title,parent_id) VALUES ($1,$2,'Too deep',$3)", [cobalt, cobaltProject, child], "23514");
});

it("rejects multirow nested inserts against the final transaction state", async () => {
  const parent = randomUUID(), middle = randomUUID(), grandchild = randomUUID();
  await rejectedDeferred(`INSERT INTO tasks(id,organization_id,project_id,title,parent_id) VALUES
    ($1,$4,$5,'root',NULL),($2,$4,$5,'middle',$1),($3,$4,$5,'grandchild',$2)`,
  [parent, middle, grandchild, cobalt, cobaltProject], "23514");
});

it("stores a conditional version increment and excludes stale updates", async () => {
  const accepted = await db.query("UPDATE tasks SET title='Accepted',version=version+1 WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND version=1 RETURNING version", [root, cobalt, cobaltProject]);
  expect(accepted.rows[0].version).toBe(2);
  const stale = await db.query("UPDATE tasks SET title='Lost',version=version+1 WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND version=1 RETURNING version", [root, cobalt, cobaltProject]);
  expect(stale.rowCount).toBe(0);
});

it("rejects activity with mismatched tenant, project, actor or version", async () => {
  await rejected("INSERT INTO activity(organization_id,project_id,task_id,actor_kind,kind) VALUES ($1,$2,$3,'system','task.edit')", [willow, willowProject, root], "23503");
  await rejected("INSERT INTO activity(organization_id,project_id,actor_kind,actor_member_id,kind) VALUES ($1,$2,'member',$3,'task.edit')", [willow, willowProject, cobaltOwner], "23503");
  await rejected("INSERT INTO activity(organization_id,project_id,actor_kind,kind,accepted_version) VALUES ($1,$2,'system','task.edit',2)", [cobalt, cobaltProject], "23514");
  await rejected("INSERT INTO activity(organization_id,project_id,task_id,actor_kind,kind,accepted_version) VALUES ($1,$2,$3,'system','task.edit',0)", [cobalt, cobaltProject, root], "23514");
  await rejected("INSERT INTO activity(organization_id,project_id,task_id,actor_kind,kind,accepted_version) VALUES ($1,$2,$3,'system','task.edit',1)", [cobalt, cobaltProject, root], "23505");
  await rejected("INSERT INTO activity(organization_id,project_id,actor_kind,kind,delta) VALUES ($1,$2,'system','task.edit','[]')", [cobalt, cobaltProject], "23514");
});

it("prevents activity mutation with restricted writer rights", async () => {
  await rejected("UPDATE activity SET kind='altered' WHERE id=$1", [activity], "42501");
  await rejected("DELETE FROM activity WHERE id=$1", [activity], "42501");
});

it("deduplicates outbox identity and validates retry and lease state", async () => {
  await rejected("INSERT INTO outbox_events(organization_id,activity_id,kind) VALUES ($1,$2,'task.created')", [cobalt, activity], "23505");
  await rejected("INSERT INTO outbox_events(organization_id,activity_id,kind) VALUES ($1,$2,'other')", [willow, activity], "23503");
  await rejected("INSERT INTO outbox_events(organization_id,activity_id,kind,payload_version) VALUES ($1,$2,'other',0)", [cobalt, activity], "23514");
  await rejected("INSERT INTO outbox_events(organization_id,activity_id,kind,attempts) VALUES ($1,$2,'other',-1)", [cobalt, activity], "23514");
  await rejected("INSERT INTO outbox_events(organization_id,activity_id,kind,state) VALUES ($1,$2,'other','leased')", [cobalt, activity], "23514");
  await rejected("UPDATE outbox_events SET payload='{}' WHERE id=$1", [id(92)], "23514");
  await db.query("UPDATE outbox_events SET state='leased',attempts=1,lease_until=now()+interval '5 minutes',lease_token=$1 WHERE id=$2", [randomUUID(), id(92)]);
  expect((await db.query("SELECT attempts FROM outbox_events WHERE id=$1", [id(92)])).rows[0].attempts).toBe(1);
});
