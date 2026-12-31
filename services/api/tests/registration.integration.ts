import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { createIdentityEmailRuntime } from "../src/email/identity-intake.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { lockIdentityRecipient } from "../src/identity/challenge.repository.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { createIdentityChallenges } from "../src/identity/challenges.js";
import { hashPassword } from "../src/identity/password.js";
import { createRegistration } from "../src/identity/registration.js";
import { createSessionService } from "../src/identity/sessions.js";
import { opaqueToken } from "../src/identity/tokens.js";
import { createOrganizationService } from "../src/organizations/service.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 10 });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
const port = Number(process.env.TEST_REDIS_PORT), redisPassword = process.env.TEST_REDIS_PASSWORD;
if (!port || !redisPassword) throw new Error("Disposable Redis required.");
const redis = new Redis({ host: "127.0.0.1", port, password: redisPassword, lazyConnect: true });
const origin = "http://localhost:3000", password = "synthetic-registration-password", displayName = "Registration Fixture";
const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
const config = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: key(60), AUTH_TRUSTED_ORIGIN: origin });
const integrations = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "mailpit",
  EMAIL_FROM: "sender@example.test", FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, REGISTRATION_ENABLED: "true",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key(61) }), INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
if (!config.success || !integrations.success) throw new Error("Invalid registration fixture.");
const secrets = createIdentityChallengeSecrets({ fingerprints: { currentVersion: "v1", versions: { v1: key(62) } },
  encryption: { currentVersion: "v1", versions: { v1: key(63) } } });
const sessions = createSessionService(prisma, config.data.AUTH_JWT_SECRET);
const identityEmail = createIdentityEmailRuntime(prisma, integrations.data, { enabled: true, secrets }, async () => true);
const defaults = { sessions, config: config.data, prisma, redis, ensureRedisReady: async () => { await redis.ping(); },
  identityEmail, integrations: integrations.data };
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const app = (overrides: Partial<typeof defaults> = {}) => createApp(checks, () => true, { ...defaults, ...overrides });
const path = "/api/v1/auth/registration";
const post = (operation: string, application = app()) =>
  request(application).post(`${path}/${operation}`).set("Origin", origin);
const complete = (token: string, application = app()) => post("complete", application).send({ token, displayName, password });
const email = () => `${randomUUID()}@example.test`;
const organizations = createOrganizationService(prisma);
const challenges = createIdentityChallenges(createIdentityChallengePolicy({ resendCooldownSeconds: 1 }), secrets);
let verifier: string;
beforeAll(async () => { await redis.connect(); verifier = await hashPassword(password); });
afterAll(async () => { redis.disconnect(); await prisma.$disconnect(); await pool.end(); });
const account = (address = email()) => prisma.user.create({
  data: { normalizedEmail: address, displayName, passwordHash: verifier },
});
async function issue(address: string, issuer = challenges, purpose: "registration" | "verify_existing_email" = "registration", userId = "") {
  return prisma.$transaction(async tx => {
    const intake = await issuer.createIntake(tx, purpose === "registration" ? { email: address, purpose }
      : { email: address, purpose, userId, credentialVersion: 0 });
    const proof = intake && await issuer.issueChallenge(tx, intake.id);
    if (!proof) throw new Error("Missing synthetic proof.");
    return proof;
  });
}
const waitUntil = (time: Date, marginMs: number) =>
  pool.query("SELECT pg_sleep_until($1::timestamptz + $2 * interval '1 millisecond')", [time, marginMs]);

it("receives generic intake and enforces the current allowlist at issuance, proof checking and completion", async () => {
  const allowed = email(), removed = email(), excluded = email();
  const restricted = { ...defaults.integrations, REGISTRATION_ALLOWED_RECIPIENTS: new Set([allowed]) };
  const identity = createIdentityEmailRuntime(prisma, restricted, { enabled: true, secrets }, async () => true);
  const registration = createRegistration(prisma, identity);
  const previousProof = await issue(removed);
  expect(await createRegistration(prisma, identityEmail).check(previousProof.token)).toBe(removed);
  for (const address of [` ${allowed.toUpperCase()} `, excluded]) {
    await expect(registration.request(address, randomUUID())).resolves.toBeUndefined();
  }
  const issuer = createIdentityChallenges(createIdentityChallengePolicy(), secrets, identity.permitsIntake);
  const blocked = await prisma.identityEmailRequest.findFirstOrThrow({ where: secrets.recipientFingerprint(excluded) });
  expect(await prisma.$transaction(tx => issuer.issueChallenge(tx, blocked.id))).toBeNull();
  expect(await prisma.identityEmailRequest.findUniqueOrThrow({ where: { id: blocked.id } })).toMatchObject({
    status: "suppressed", recipientCiphertext: null,
  });
  const intake = await prisma.identityEmailRequest.findFirstOrThrow({ where: secrets.recipientFingerprint(allowed) });
  const proof = await prisma.$transaction(tx => issuer.issueChallenge(tx, intake.id));
  expect(proof).not.toBeNull();
  expect(await registration.check(proof!.token)).toBe(allowed);
  await registration.complete({ token: proof!.token, displayName, password }, randomUUID());
  expect(await prisma.user.findUnique({ where: { normalizedEmail: allowed } })).toBeTruthy();
  await expect(registration.check(previousProof.token)).rejects.toMatchObject({ code: "INVALID_OR_EXPIRED_LINK" });
  await expect(registration.complete({ token: previousProof.token, displayName, password }, randomUUID()))
    .rejects.toMatchObject({ code: "INVALID_OR_EXPIRED_LINK" });
  expect(await prisma.user.findUnique({ where: { normalizedEmail: removed } })).toBeNull();
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: previousProof.id } })).toMatchObject({ consumedAt: null });
});

it("keeps intake generic and encrypted for new, existing, disabled and recipient-limited addresses", async () => {
  const address = email(), existing = await account(), disabled = await account();
  await prisma.user.update({ where: { id: disabled.id }, data: { disabledAt: disabled.createdAt } });
  for (const submitted of [` ${address.toUpperCase()} `, existing.normalizedEmail, disabled.normalizedEmail]) {
    const response = await post("request").send({ email: submitted }).expect(202, { accepted: true });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
  }
  for (let n = 0; n < 6; n++) await post("request").send({ email: address }).expect(202, { accepted: true });
  const rows = await prisma.identityEmailRequest.findMany({ where: {
    purpose: "registration", ...secrets.recipientFingerprint(address),
  } });
  expect(rows).toHaveLength(6);
  expect(rows.every(row => row.status === "pending" && Boolean(row.recipientCiphertext) && row.userId === null)).toBe(true);
  expect(await prisma.outboxEvent.count({ where: { identityIntakeId: { in: rows.map(row => row.id) }, kind: "identity.email_intake" } })).toBe(6);
  for (const user of [existing, disabled]) {
    const intake = await prisma.identityEmailRequest.findFirstOrThrow({ where: secrets.recipientFingerprint(user.normalizedEmail) });
    expect(await prisma.$transaction(tx => challenges.issueChallenge(tx, intake.id))).toBeNull();
    expect(await prisma.identityEmailRequest.findUniqueOrThrow({ where: { id: intake.id } })).toMatchObject({
      status: "suppressed", recipientCiphertext: null,
    });
  }
});

it("enforces origin, strict bounded JSON, gate, Redis readiness and active or refreshable sessions", async () => {
  const address = email();
  await post("request", app({ integrations: { ...defaults.integrations, REGISTRATION_ENABLED: false } })).send({ email: address }).expect(404);
  await post("request", app({ identityEmail: { ...identityEmail, enabled: false } })).send({ email: address }).expect(404);
  await request(app()).post(path + "/request").send({ email: address }).expect(403);
  await post("request").set("Origin", "https://foreign.example.test").send({ email: address }).expect(403);
  await post("request").send({ email: address, organizationId: randomUUID() }).expect(400);
  await post("request").send({ email: "x".repeat(4200) }).expect(413);
  await post("request").set("Content-Type", "application/json").set("Content-Encoding", "gzip").send("{}").expect(415);
  const unavailable = app({ ensureRedisReady: async () => { throw new Error("Synthetic Redis failure."); } });
  await post("request", unavailable).send({ email: address }).expect(503);
  expect(await prisma.identityEmailRequest.count({ where: secrets.recipientFingerprint(address) })).toBe(0);
  const proof = await issue(address), user = await account();
  const session = await sessions.login(user.normalizedEmail, password, randomUUID());
  for (const cookie of [`ws_access=${session.accessToken}`, `ws_refresh=${session.refreshToken}`]) {
    const denied = await post("complete").set("Cookie", cookie).send({ token: proof.token, displayName, password }).expect(409);
    expect(denied.headers["set-cookie"]).toBeUndefined();
  }
  await post("check", unavailable).send({ token: proof.token }).expect(503);
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({ consumedAt: null });
});

it("checks proofs without mutation, rolls back audit failures, and creates exactly one account on replay", async () => {
  const address = email(), proof = await issue(address);
  for (let n = 0; n < 2; n++) {
    const checked = await post("check").send({ token: proof.token }).expect(204);
    expect(checked.text).toBe("");
  }
  expect(await prisma.user.findUnique({ where: { normalizedEmail: address } })).toBeNull();
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({ consumedAt: null });
  for (const invalid of ["short", "x".repeat(129)]) {
    await post("complete").send({ token: proof.token, displayName, password: invalid }).expect(400);
  }
  await post("complete").send({ token: proof.token, displayName, password, platformAdmin: true }).expect(400);
  const broken = prisma.$extends({ query: { auditEvent: { create() { throw new Error("Synthetic audit failure."); } } } });
  await complete(proof.token, app({ prisma: broken as unknown as PrismaClient })).expect(500);
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({ consumedAt: null });
  expect(await prisma.user.findUnique({ where: { normalizedEmail: address } })).toBeNull();
  const results = await Promise.all([complete(proof.token), complete(proof.token)]);
  expect(results.map(r => r.status).sort()).toEqual([201, 400]);
  const created = results.find(r => r.status === 201)!;
  expect(created.body).toEqual({ registered: true });
  expect(created.headers["set-cookie"]).toBeUndefined();
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: address } });
  expect(user).toMatchObject({ identityOrigin: "public_registration", emailVerifiedAt: expect.any(Date),
    emailVerificationMethod: "registration", emailRecoveryPolicy: "verified_email", platformAdmin: false, displayName });
  expect(user.passwordHash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(0);
  expect(await prisma.projectMembership.count({ where: { member: { userId: user.id } } })).toBe(0);
  expect(await prisma.auditEvent.findMany({ where: { action: "user.created", subjectKey: user.id } })).toMatchObject([
    { organizationId: null, actorUserId: user.id, detail: { method: "registration" } },
  ]);
  await post("check").send({ token: proof.token }).expect(400);
  await request(app()).post("/api/v1/auth/login").set("Origin", origin).send({ email: address, password }).expect(200);
});

it("rejects wrong-purpose, unknown, invalidated and database-expired proofs uniformly", async () => {
  const user = await account(), other = await issue(user.normalizedEmail, challenges, "verify_existing_email", user.id);
  const invalidated = await issue(email());
  await prisma.$transaction(tx => challenges.invalidateChallenge(tx, invalidated.id, { purpose: "registration" }));
  const expired = await issue(email(), createIdentityChallenges(createIdentityChallengePolicy({ registrationTtlSeconds: 1 }), secrets));
  await waitUntil(expired.expiresAt, 10);
  for (const token of [other.token, opaqueToken(), invalidated.token, expired.token, "malformed"]) {
    const response = await post("check").send({ token }).expect(400);
    expect(response.body.error.code).toBe("INVALID_OR_EXPIRED_LINK");
  }
});

it("rechecks database expiry after waiting for the recipient lock", async () => {
  const address = email();
  const proof = await issue(address, createIdentityChallenges(createIdentityChallengePolicy({ registrationTtlSeconds: 4 }), secrets));
  let completing: PromiseLike<request.Response> | undefined;
  await prisma.$transaction(async tx => {
    await lockIdentityRecipient(tx, secrets.recipientFingerprint(address));
    completing = complete(proof.token).then(response => response);
    await expect.poll(async () => {
      const { rowCount } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%identity_challenge_recipients%'");
      return Boolean(rowCount);
    }, { timeout: 2500 }).toBe(true);
    await waitUntil(proof.expiresAt, 10);
  }, { timeout: 7000 });
  expect((await completing)?.status).toBe(400);
  expect(await prisma.user.findUnique({ where: { normalizedEmail: address } })).toBeNull();
});

it("serializes sibling proofs and retires redundant intake", async () => {
  const address = email(), first = await issue(address);
  await waitUntil(first.issuedAt, 1010);
  const second = await issue(address);
  const queued = await prisma.$transaction(tx => identityEmail.enqueueIntake(tx, { purpose: "registration", email: address }));
  if (!queued) throw new Error("Missing synthetic intake.");
  const results = await Promise.all([complete(first.token), complete(second.token)]);
  expect(results.map(r => r.status).sort()).toEqual([201, 400]);
  const rows = await prisma.identityChallenge.findMany({ where: { id: { in: [first.id, second.id] } } });
  expect(rows.filter(row => row.consumedAt !== null)).toHaveLength(1);
  expect(rows.filter(row => row.invalidatedAt !== null && row.recipientCiphertext === null && row.tokenDigest === null)).toHaveLength(1);
  expect(await prisma.identityEmailRequest.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
    status: "suppressed", recipientCiphertext: null,
  });
  expect(await prisma.$transaction(tx => challenges.issueChallenge(tx, queued.id))).toBeNull();
});

it("preserves the canonical winner and invitation state across concurrent provisioning", async () => {
  const owner = await account(), address = email(), proof = await issue(address);
  const org = await organizations.create(owner.id, "Synthetic organization", randomUUID());
  const offer = await organizations.invite(owner.id, org.id, address.toUpperCase(), "member", randomUUID());
  if (!offer.token) throw new Error("Missing synthetic invitation.");
  const invitePassword = "synthetic-invitation-password";
  const [registration, invitation] = await Promise.all([
    complete(proof.token),
    organizations.provision({ token: offer.token, displayName: "Invitation Fixture", password: invitePassword },
      randomUUID(), async () => {}, true).then(() => true, (error: unknown) => {
      if (!(error instanceof Error) || !("status" in error) || error.status !== 409) throw error;
      return false;
    }),
  ]);
  expect(registration.status).toBe(invitation ? 400 : 201);
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: address } });
  expect(user.displayName).toBe(invitation ? "Invitation Fixture" : displayName);
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(invitation ? 1 : 0);
  if (!invitation) expect((await organizations.invitations(owner.id, org.id))[0].state).toBe("pending");
  expect(await prisma.auditEvent.count({ where: { action: "user.created", subjectKey: user.id, organizationId: null } })).toBe(1);
});

it("rejects registration when the account was created after proof issuance", async () => {
  const address = email(), proof = await issue(address), existing = await account(address);
  await complete(proof.token).expect(400);
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: address } });
  expect(user.id === existing.id && user.passwordHash === verifier).toBe(true);
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({ consumedAt: null });
});

it("leaves a racing invitation redeemable when registration wins", async () => {
  const owner = await account(), address = email(), proof = await issue(address);
  const org = await organizations.create(owner.id, "Another synthetic organization", randomUUID());
  const offer = await organizations.invite(owner.id, org.id, address, "member", randomUUID());
  if (!offer.token) throw new Error("Missing synthetic invitation.");
  const provision = organizations.provision({ token: offer.token, displayName: "Invitation Fixture",
    password: "synthetic-invitation-password" }, randomUUID(), async () => {
    await complete(proof.token).expect(201);
  }, true);
  await expect(provision).rejects.toMatchObject({ code: "INVITATION_UNAVAILABLE" });
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: address } });
  expect(user.displayName).toBe(displayName);
  expect((await organizations.invitations(owner.id, org.id))[0].state).toBe("pending");
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(0);
  await organizations.accept(user.id, offer.token, randomUUID());
  expect((await organizations.invitations(owner.id, org.id))[0].state).toBe("accepted");
});
