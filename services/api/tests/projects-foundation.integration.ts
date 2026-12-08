import { Pool, type PoolClient } from "pg";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 2 });
let db: PoolClient;
const cobalt = "00000000-013b-4000-8000-000000000001";
const willow = "00000000-013b-4000-8000-000000000002";
const cobaltMember = "00000000-013b-4000-8000-000000000021";
const willowMember = "00000000-013b-4000-8000-000000000022";
const cobaltTeam = "00000000-013b-4000-8000-000000000051";
const willowTeam = "00000000-013b-4000-8000-000000000052";
const cobaltProject = "00000000-013b-4000-8000-000000000061";
const willowProject = "00000000-013b-4000-8000-000000000062";

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
beforeEach(async () => { db = await pool.connect(); await db.query("BEGIN"); });
afterEach(async () => { try { await db.query("ROLLBACK"); } finally { db.release(); } });
afterAll(async () => { await pool.end(); });

it("seeds distinct teams and explicit project grants in both tenants", async () => {
  expect((await db.query("SELECT organization_id FROM teams WHERE id IN ($1,$2) ORDER BY organization_id", [cobaltTeam, willowTeam])).rows)
    .toEqual([{ organization_id: cobalt }, { organization_id: willow }]);
  expect((await db.query("SELECT organization_id FROM project_memberships WHERE project_id IN ($1,$2) ORDER BY organization_id", [cobaltProject, willowProject])).rows)
    .toEqual([{ organization_id: cobalt }, { organization_id: willow }]);
});

it("team roster membership creates no project grant", async () => {
  const member = "00000000-013b-4000-8000-000000000023";
  await db.query("INSERT INTO team_memberships(organization_id,team_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltTeam, member]);
  expect((await db.query("SELECT 1 FROM project_memberships WHERE organization_id=$1 AND member_id=$2", [cobalt, member])).rowCount).toBe(0);
});

it("rejects cross-tenant team and project membership joins", async () => {
  await expect(db.query("INSERT INTO team_memberships(organization_id,team_id,member_id) VALUES ($1,$2,$3)", [cobalt, willowTeam, cobaltMember]))
    .rejects.toMatchObject({ code: "23503" });
  await db.query("ROLLBACK"); await db.query("BEGIN");
  await expect(db.query("INSERT INTO project_memberships(organization_id,project_id,member_id) VALUES ($1,$2,$3)", [cobalt, willowProject, cobaltMember]))
    .rejects.toMatchObject({ code: "23503" });
});

it("rejects cross-tenant people in an otherwise matching team or project", async () => {
  await expect(db.query("INSERT INTO team_memberships(organization_id,team_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltTeam, willowMember]))
    .rejects.toMatchObject({ code: "23503" });
  await db.query("ROLLBACK"); await db.query("BEGIN");
  await expect(db.query("INSERT INTO project_memberships(organization_id,project_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltProject, willowMember]))
    .rejects.toMatchObject({ code: "23503" });
});

it("rejects duplicate roster and project grant rows", async () => {
  await expect(db.query("INSERT INTO team_memberships(organization_id,team_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltTeam, cobaltMember]))
    .rejects.toMatchObject({ code: "23505" });
  await db.query("ROLLBACK"); await db.query("BEGIN");
  await expect(db.query("INSERT INTO project_memberships(organization_id,project_id,member_id) VALUES ($1,$2,$3)", [cobalt, cobaltProject, cobaltMember]))
    .rejects.toMatchObject({ code: "23505" });
});

it("rejects unknown team, project and member references", async () => {
  const absent = "00000000-013b-4000-8000-000000999999";
  for (const [table, resource] of [["team_memberships", "team_id"], ["project_memberships", "project_id"]]) {
    await expect(db.query(`INSERT INTO ${table}(organization_id,${resource},member_id) VALUES ($1,$2,$3)`, [cobalt, absent, cobaltMember]))
      .rejects.toMatchObject({ code: "23503" });
    await db.query("ROLLBACK"); await db.query("BEGIN");
    await expect(db.query(`INSERT INTO ${table}(organization_id,${resource},member_id) VALUES ($1,$2,$3)`, [cobalt, table === "team_memberships" ? cobaltTeam : cobaltProject, absent]))
      .rejects.toMatchObject({ code: "23503" });
    await db.query("ROLLBACK"); await db.query("BEGIN");
  }
});

it("enforces canonical team names and nonblank project titles", async () => {
  await expect(db.query("INSERT INTO teams(organization_id,name,canonical_name) VALUES ($1,' Engineering ','Engineering')", [cobalt]))
    .rejects.toMatchObject({ code: "23514" });
  await db.query("ROLLBACK"); await db.query("BEGIN");
  await expect(db.query("INSERT INTO projects(organization_id,project_key,title) VALUES ($1,'NEW','  ')", [cobalt]))
    .rejects.toMatchObject({ code: "23514" });
});

it("declares RESTRICT deletion on every new foreign key", async () => {
  const result = await db.query(`SELECT conname, confdeltype FROM pg_constraint
    WHERE contype='f' AND conrelid IN ('teams'::regclass,'projects'::regclass,'team_memberships'::regclass,'project_memberships'::regclass)`);
  expect(result.rows).toHaveLength(6);
  expect(result.rows.every(row => row.confdeltype === "r")).toBe(true);
});
