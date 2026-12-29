import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { seedFixtures } from "../prisma/fixtures.js";
import { localDatabase } from "../prisma/targets.js";
import { normalizeEmail } from "../src/identity/email.js";
import { createIdentityRepository } from "../src/identity/identity.repository.js";
import { createCredentialService, AuthenticationError } from "../src/identity/credentials.js";
import { parseEnvironment } from "../src/config/env.js";
import { createDependencies } from "../src/dependencies/index.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 2 });
let db: PoolClient;
let cobalt: string, willow: string, sponsor: string, otherOwner: string, sharedUser: string;

beforeAll(async () => {
  const identity = await pool.query("SELECT current_database() AS name");
  expect(identity.rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
  const owners = await pool.query(`SELECT o.slug, o.id, m.id AS member FROM organizations o
    JOIN memberships m ON m.organization_id = o.id WHERE m.role = 'owner' AND o.slug IN ('cobalt','willow') ORDER BY o.slug`);
  [cobalt, willow] = owners.rows.map((row) => row.id);
  [sponsor, otherOwner] = owners.rows.map((row) => row.member);
  sharedUser = (await pool.query("SELECT id FROM users WHERE normalized_email = 'shared@example.test'")).rows[0].id;
});
beforeEach(async () => {
  db = await pool.connect();
  await db.query("BEGIN");
});
afterEach(async () => {
  try { await db.query("ROLLBACK"); } finally { db.release(); }
});
afterAll(async () => { await pool.end(); });

const insertUser = (email: string) => db.query("INSERT INTO users(normalized_email,display_name,password_hash) VALUES ($1,'Fixture','!') RETURNING id", [email]);
const invite = (inviter: string, accepted: string | null = null, state = "pending") =>
  db.query(`INSERT INTO invitations(organization_id,inviter_id,accepted_member_id,state,normalized_email,offered_role,
    token_digest,expires_at,resolved_at) VALUES ($1,$2,$3,$4,'trial@example.test','member',$5,now()+interval '1 hour',
    CASE WHEN $4='pending' THEN NULL ELSE now() END)`, [cobalt, inviter, accepted, state, randomBytes(32)]);
const session = async () => (await db.query("INSERT INTO auth_sessions(user_id,expires_at) VALUES ($1,now()+interval '1 day') RETURNING id", [sharedUser])).rows[0].id;
const token = async (family: string, predecessor: string | null, spent: boolean) =>
  (await db.query(`INSERT INTO refresh_tokens(session_id,predecessor_id,digest,expires_at,used_at)
    VALUES ($1,$2,$3,now()+interval '1 hour', CASE WHEN $4 THEN now() END) RETURNING id`,
  [family, predecessor, randomBytes(32), spent])).rows[0].id;
const memberEvent = (org: string | null, member: string | null) =>
  db.query(`INSERT INTO audit_events(organization_id,actor_kind,actor_member_id,action,subject_type,request_id)
    VALUES ($1,'member',$2,'session.created','session','integration')`, [org, member]);

it("creates a global user and a scoped membership in a new organization", async () => {
  const user = await insertUser(normalizeEmail(" New@Example.Test "));
  const org = await db.query("INSERT INTO organizations(slug,name) VALUES ('integration-new','Fixture') RETURNING id");
  expect((await db.query("INSERT INTO memberships(organization_id,user_id,role) VALUES ($1,$2,'owner')",
    [org.rows[0].id, user.rows[0].id])).rowCount).toBe(1);
});
it("allows a shared user to hold distinct roles in two organizations", async () => {
  const result = await db.query("SELECT organization_id,role FROM memberships WHERE user_id=$1 ORDER BY role", [sharedUser]);
  expect(result.rows).toEqual([{ organization_id: cobalt, role: "manager" }, { organization_id: willow, role: "member" }]);
});
it("rejects duplicate canonical email after normalization", async () => {
  await expect(insertUser(normalizeEmail("  SHARED@Example.Test\t"))).rejects.toMatchObject({ code: "23505", constraint: "users_normalized_email_key" });
});
it("represents a platform administrator without tenant grants and retains a removed member", async () => {
  const admin = await db.query(`SELECT u.platform_admin, m.id FROM users u LEFT JOIN memberships m ON m.user_id=u.id
    WHERE u.normalized_email='platform-admin@example.test'`);
  expect(admin.rows).toEqual([{ platform_admin: true, id: null }]);
  const former = await db.query(`SELECT m.organization_id FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE u.normalized_email='former@example.test' AND m.removed_at IS NOT NULL`);
  expect(former.rows).toEqual([{ organization_id: willow }]);
});
it("rejects a direct write with a noncanonical email", async () => {
  await expect(insertUser(" Raw@Example.Test ")).rejects.toMatchObject({ code: "23514", constraint: "users_email_canonical" });
});
it("defaults unclassified users to unverified legacy accounts and accepts recorded registration proof", async () => {
  const { rows: [{ id }] } = await insertUser("proof@example.test");
  const { rows: [account] } = await db.query(`SELECT identity_origin, email_recovery_policy, email_verified_at,
    email_verification_method, credential_version, credential_changed_at FROM users WHERE id=$1`, [id]);
  expect(account).toEqual({ identity_origin: "legacy", email_recovery_policy: "review_required", email_verified_at: null,
    email_verification_method: null, credential_version: 0, credential_changed_at: null });
  expect((await db.query(`UPDATE users SET identity_origin='public_registration', email_verified_at=now(),
    email_verification_method='registration', email_recovery_policy='verified_email' WHERE id=$1`, [id])).rowCount).toBe(1);
});
it.each([
  ["email_verified_at=now()", "users_email_verification_pair"],
  ["email_verification_method='registration'", "users_email_verification_pair"],
  ["email_verified_at=now(), email_verification_method='message_delivered'", "users_email_verification_method"],
  ["identity_origin='unknown'", "users_identity_origin"],
  ["email_recovery_policy='unrestricted'", "users_email_recovery_policy"],
  ["credential_version=-1", "users_credential_version"],
  ["identity_origin='public_registration'", "users_public_registration_proof"],
])("rejects invalid account metadata: %s", async (metadata, constraint) => {
  const { rows: [{ id }] } = await insertUser("invalid-proof@example.test");
  await expect(db.query(`UPDATE users SET ${metadata} WHERE id=$1`, [id])).rejects.toMatchObject({ code: "23514", constraint });
});
it("rejects a second membership of the same user in the same tenant", async () => {
  await expect(db.query("INSERT INTO memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [cobalt, sharedUser]))
    .rejects.toMatchObject({ code: "23505", constraint: "memberships_organization_id_user_id_key" });
});
it("rejects an unknown organization role", async () => {
  await expect(db.query("UPDATE memberships SET role='platform_admin' WHERE id=$1", [sponsor])).rejects.toMatchObject({ code: "23514", constraint: "memberships_role" });
});
it("accepts pending invitations with no accepter and deduplicates their canonical email", async () => {
  await invite(sponsor);
  await expect(invite(sponsor)).rejects.toMatchObject({ code: "23505", constraint: "invitations_one_pending_email" });
});
it("rejects another tenant's invitation sponsor", async () => {
  await expect(invite(otherOwner)).rejects.toMatchObject({ code: "23503", constraint: "invitations_organization_id_inviter_id_fkey" });
});
it("rejects another tenant's invitation accepter", async () => {
  await expect(invite(sponsor, otherOwner, "accepted")).rejects.toMatchObject({ code: "23503", constraint: "invitations_organization_id_accepted_member_id_fkey" });
});
it("requires a member reference for an accepted invitation", async () => {
  await expect(invite(sponsor, null, "accepted")).rejects.toMatchObject({ code: "23514", constraint: "invitations_resolution" });
});
it("allows a root token and a successor in the same session", async () => {
  const family = await session();
  const root = await token(family, null, true);
  expect(await token(family, root, false)).toEqual(expect.any(String));
});
it("rejects a predecessor from another session", async () => {
  const root = await token(await session(), null, true);
  await expect(token(await session(), root, false)).rejects.toMatchObject({ code: "23503", constraint: "refresh_tokens_session_id_predecessor_id_fkey" });
});
it("rejects a second unspent token", async () => {
  const family = await session();
  await token(family, null, false);
  await expect(token(family, null, false)).rejects.toMatchObject({ code: "23505", constraint: "refresh_tokens_one_unspent" });
});
it("rejects branching token lineage", async () => {
  const family = await session();
  const root = await token(family, null, true);
  await token(family, root, true);
  await expect(token(family, root, false)).rejects.toMatchObject({ code: "23505", constraint: "refresh_tokens_one_successor" });
});
it("rejects a malformed token digest", async () => {
  await expect(db.query("INSERT INTO refresh_tokens(session_id,digest,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
    [await session(), Buffer.alloc(8)])).rejects.toMatchObject({ code: "23514", constraint: "refresh_tokens_digest_size" });
});
it("requires tenant ownership when a member actor is present", async () => {
  await expect(memberEvent(null, sponsor)).rejects.toMatchObject({ code: "23514", constraint: "audit_events_actor_scope" });
});
it("requires a member identity even when the tenant is present", async () => {
  await expect(memberEvent(cobalt, null)).rejects.toMatchObject({ code: "23514", constraint: "audit_events_actor_scope" });
});
it("rejects cross-tenant audit authorship", async () => {
  await expect(memberEvent(willow, sponsor)).rejects.toMatchObject({ code: "23503", constraint: "audit_events_organization_id_actor_member_id_fkey" });
});
it("allows an explicitly global system audit event", async () => {
  expect((await db.query("INSERT INTO audit_events(actor_kind,action,subject_type,request_id) VALUES ('system','session.revoked','session','integration')")).rowCount).toBe(1);
});
it.each(["user.email_verified", "user.password_reset", "user.password_changed", "user.profile_updated", "user.recovery_policy_changed"])("allows %s exclusively as a global action", async action => {
  const insert = (organizationId: string | null) => db.query(`INSERT INTO audit_events
    (organization_id,actor_kind,action,subject_type,subject_key,request_id) VALUES ($1,'system',$2,'user',$3,'integration')`,
  [organizationId, action, sharedUser]);
  expect((await insert(null)).rowCount).toBe(1);
  await expect(insert(cobalt)).rejects.toMatchObject({ code: "23514", constraint: "audit_events_account_lifecycle_global" });
});
it("preserves historical authorship after membership deactivation", async () => {
  await db.query("UPDATE memberships SET removed_at=now() WHERE id=$1", [sponsor]);
  const result = await db.query(`SELECT m.id FROM audit_events a JOIN memberships m
    ON (m.organization_id,m.id)=(a.organization_id,a.actor_member_id) WHERE m.removed_at IS NOT NULL AND m.id=$1`, [sponsor]);
  expect(result.rows).toContainEqual({ id: sponsor });
});
it.each(["UPDATE audit_events SET detail='{}' WHERE false", "DELETE FROM audit_events WHERE false"])("rejects audit DML: %s", async (sql) => {
  // A restricted writer is denied by grants. The append-only trigger also guards owner DML.
  await expect(db.query(sql)).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
});
it("rolls back earlier writes after a forced constraint failure", async () => {
  const email = `${randomUUID()}@example.test`;
  await insertUser(email);
  await expect(insertUser(email)).rejects.toMatchObject({ code: "23505" });
  await db.query("ROLLBACK");
  expect((await db.query("SELECT id FROM users WHERE normalized_email=$1", [email])).rows).toEqual([]);
});
it("seeds twice without changing fixture cardinality or identifiers", async () => {
  const snapshot = async () => {
    const ids: string[][] = [];
    for (const table of ["organizations", "users", "memberships", "invitations", "audit_events"]) {
      ids.push((await db.query(`SELECT id FROM ${table} WHERE id::text LIKE '00000000-013b-%' ORDER BY id`)).rows.map((row) => row.id));
    }
    return ids;
  };
  const before = await snapshot();
  expect(before.map((ids) => ids.length)).toEqual([2, 6, 6, 1, 1]);
  await seedFixtures(url.href);
  await seedFixtures(url.href);
  expect(await snapshot()).toEqual(before);
  const { rows } = await db.query(`SELECT DISTINCT identity_origin, email_recovery_policy, email_verified_at, email_verification_method
    FROM users WHERE id::text LIKE '00000000-013b-%'`);
  expect(rows).toEqual([{ identity_origin: "synthetic", email_recovery_policy: "operator_only",
    email_verified_at: null, email_verification_method: null }]);
});
it.each(["worksphere_dev", "worksphere_shadow", "production"])("refuses integration target %s", (name) => {
  expect(() => localDatabase(`postgresql://localhost/${name}`, ["worksphere_test"])).toThrow();
});

it("shares a live bounded pool between readiness and Prisma and closes it once", async () => {
  const environment = parseEnvironment({
    POSTGRES_HOST: url.hostname.replace(/^\[|\]$/g, ""), POSTGRES_PORT: url.port || "5432",
    POSTGRES_DB: "worksphere_test", POSTGRES_USER: decodeURIComponent(url.username),
    POSTGRES_PASSWORD: decodeURIComponent(url.password) || "trust-fixture", REDIS_PASSWORD: "unused-fixture",
    AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000",
  });
  if (!environment.success) throw new Error("Invalid integration configuration");
  const deps = createDependencies(environment.data);
  const connect = vi.spyOn(Pool.prototype, "connect");
  const end = vi.spyOn(Pool.prototype, "end");
  try {
    expect(await deps.checks.postgres()).toBe(true);
    const readinessPool = connect.mock.contexts[0];
    if (!(readinessPool instanceof Pool)) throw new Error("Readiness did not use the API's pg.Pool.");
    expect(await deps.prisma.organization.count()).toBeGreaterThanOrEqual(2);
    expect(connect.mock.contexts.length).toBeGreaterThan(1);
    expect(new Set(connect.mock.contexts)).toEqual(new Set([readinessPool]));
    expect(readinessPool.options.max).toBe(5);
    await Promise.all([deps.close(), deps.close()]);
    expect(end).toHaveBeenCalledOnce();
    expect(end.mock.contexts[0]).toBe(readinessPool);
  } finally {
    await deps.close();
    connect.mockRestore();
    end.mockRestore();
  }
});

it("looks up a canonical identity through Prisma on real PostgreSQL", async () => {
  const environment = parseEnvironment({
    POSTGRES_HOST: url.hostname.replace(/^\[|\]$/g, ""), POSTGRES_PORT: url.port || "5432",
    POSTGRES_DB: "worksphere_test", POSTGRES_USER: decodeURIComponent(url.username),
    POSTGRES_PASSWORD: decodeURIComponent(url.password) || "trust-fixture", REDIS_PASSWORD: "unused-fixture",
    AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000",
  });
  if (!environment.success) throw new Error("Invalid integration configuration");
  const deps = createDependencies(environment.data);
  try {
    const repository = createIdentityRepository(deps.prisma);
    const record = await repository.findByEmail(normalizeEmail(" SHARED@EXAMPLE.TEST "));
    expect(record).toMatchObject({ id: sharedUser, normalizedEmail: "shared@example.test", passwordHash: "!" });
    await expect(createCredentialService(repository).verifyCredentials("SHARED@EXAMPLE.TEST", "synthetic-secret-15"))
      .rejects.toEqual(new AuthenticationError());
  } finally {
    await deps.close();
  }
});
