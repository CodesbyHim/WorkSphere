import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { createIdentityChallengeSecrets, identityTokenDigest } from "../src/identity/challenge-secrets.js";
import { createIdentityChallenges } from "../src/identity/challenges.js";
import { expireIdentityRequest, finishIdentityRequest, identityDatabaseTime, lockIdentityRecipient } from "../src/identity/challenge.repository.js";
import { opaqueToken } from "../src/identity/tokens.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 12 }) });
const secrets = createIdentityChallengeSecrets({
  fingerprints: { currentVersion: "test", versions: { test: Buffer.alloc(32, 9).toString("base64url") } },
  encryption: { currentVersion: "test", versions: { test: Buffer.alloc(32, 10).toString("base64url") } },
});
const service = createIdentityChallenges(createIdentityChallengePolicy(), secrets);
const email = () => `${randomUUID()}@example.test`;
const addAccount = () => db.user.create({ data: {
  normalizedEmail: email(), displayName: "Identity proof fixture", passwordHash: "!",
  emailVerifiedAt: new Date(), emailVerificationMethod: "authenticated_challenge", emailRecoveryPolicy: "verified_email",
} });
type Service = typeof service;
type Intake = Parameters<Service["createIntake"]>[1];
const intake = async (input: Intake, api = service) => {
  const row = await db.$transaction(tx => api.createIntake(tx, input));
  if (!row) throw new Error("Expected synthetic intake.");
  return row;
};
const issue = (id: string, api = service) => db.$transaction(tx => api.issueChallenge(tx, id));
const issued = async (input: Intake, api = service) => {
  const row = await issue((await intake(input, api)).id, api);
  if (!row) throw new Error("Expected synthetic challenge.");
  return row;
};
const consume = (input: Parameters<Service["consumeProof"]>[1]) => db.$transaction(tx => service.consumeProof(tx, input));

async function expectBlockedBy(tx: Prisma.TransactionClient, pid: number) {
  await expect.poll(async () => {
    const [{ blocked }] = await tx.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::integer=ANY(pg_blocking_pids(pid))
    ) AS blocked`;
    return blocked;
  }, { timeout: 2000 }).toBe(true);
}

beforeAll(async () => {
  const [{ name }] = await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(name).toBe("worksphere_test");
});
afterAll(async () => { await db.$disconnect(); });

// Seed reservations with database-relative times to exercise rolling windows without delaying tests.
async function historicalProof(input: Intake, ageSeconds: number, userId?: string, token = opaqueToken()) {
  return db.$transaction(async tx => {
    const now = await identityDatabaseTime(tx);
    const issuedAt = new Date(now.getTime() - ageSeconds * 1000);
    const expiry = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);
    const intakeId = randomUUID(), id = randomUUID();
    const scope = { id: intakeId, purpose: input.purpose, kind: "intake" } as const;
    const key = secrets.recipientFingerprint(input.email);
    await lockIdentityRecipient(tx, key);
    await tx.identityEmailRequest.create({ data: {
      id: intakeId, purpose: input.purpose, requestId: randomUUID(), createdAt: issuedAt, expiresAt: expiry(600),
      ...key, ...secrets.encryptRecipient(scope, input.email),
      ...(input.purpose === "verify_existing_email" ? { userId: input.userId, credentialVersion: input.credentialVersion } : {}),
    } });
    await tx.identityChallenge.create({ data: {
      id, intakeId, purpose: input.purpose, ...key, issuedAt, expiresAt: expiry(3600), tokenDigest: identityTokenDigest(input.purpose, token),
      ...(userId ? { userId, credentialVersion: 0 } : {}),
      ...(input.purpose === "registration" ? secrets.encryptRecipient({ ...scope, id, kind: "challenge" }, input.email) : {}),
    } });
    await finishIdentityRequest(tx, intakeId, "processed", issuedAt);
    return { id, token };
  });
}

it.runIf(process.env.TEST_IDENTITY_CHALLENGE_UPGRADE === "1")("preserves existing identity metadata, membership and sessions across upgrade", async () => {
  const account = await db.user.findUniqueOrThrow({ where: { id: "00000000-0000-4000-8000-000000000961" },
    include: { memberships: true, sessions: true } });
  expect(account).toMatchObject({ normalizedEmail: "challenge-upgrade@example.test", identityOrigin: "operator",
    passwordHash: "!", credentialVersion: 7, emailRecoveryPolicy: "operator_only", emailVerifiedAt: null,
    memberships: [{ organizationId: "00000000-0000-4000-8000-000000000962", role: "owner", removedAt: null }],
    sessions: [{ id: "00000000-0000-4000-8000-000000000963", revokedAt: null }] });
});

it("persists encrypted intake and registration data, retires it on consumption and rejects cross-purpose replay", async () => {
  const recipient = email();
  const request = await intake({ email: ` ${recipient.toUpperCase()} `, purpose: "registration" });
  const pending = await db.identityEmailRequest.findUniqueOrThrow({ where: { id: request.id } });
  expect(pending).toMatchObject({ status: "pending", userId: null, credentialVersion: null });
  expect(pending.expiresAt.getTime() - pending.createdAt.getTime()).toBe(600_000);
  expect(Buffer.from(pending.recipientCiphertext!).includes(recipient)).toBe(false);
  const proof = await issue(request.id);
  if (!proof) throw new Error("Expected issued proof.");
  const stored = await db.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } });
  expect(stored.expiresAt.getTime() - stored.issuedAt.getTime()).toBe(3_600_000);
  expect(Buffer.from(stored.tokenDigest!)).toEqual(identityTokenDigest("registration", proof.token));
  expect(Buffer.from(stored.recipientCiphertext!).includes(recipient)).toBe(false);
  expect(JSON.stringify([pending, stored])).not.toContain(proof.token);
  expect(JSON.stringify([pending, stored])).not.toContain(recipient);
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
    status: "processed", recipientFingerprint: null, recipientCiphertext: null, recipientNonce: null, encryptionKeyVersion: null,
  });
  expect(await service.checkProof(db, { purpose: "registration", token: proof.token })).toEqual({ email: recipient });
  expect(await consume({ purpose: "password_reset", token: proof.token })).toBeNull();
  expect(await consume({ purpose: "registration", token: proof.token })).toEqual({ id: proof.id, email: recipient });
  expect(await consume({ purpose: "registration", token: proof.token })).toBeNull();
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({
    consumedAt: expect.any(Date), invalidatedAt: null, tokenDigest: null, recipientCiphertext: null, recipientNonce: null,
  });
});

it("binds verification and reset to the exact account, canonical address and current credential version", async () => {
  const user = await addAccount(), other = await addAccount();
  const verify = await issued({ purpose: "verify_existing_email", email: user.normalizedEmail, userId: user.id, credentialVersion: 0 });
  const reset = await issued({ purpose: "password_reset", email: user.normalizedEmail });
  const stored = await db.identityChallenge.findUniqueOrThrow({ where: { id: reset.id } });
  expect(stored).toMatchObject({ userId: user.id, credentialVersion: 0, recipientCiphertext: null });
  expect(stored.expiresAt.getTime() - stored.issuedAt.getTime()).toBe(1_800_000);
  expect(await consume({ purpose: "verify_existing_email", userId: other.id, token: verify.token })).toBeNull();
  expect(await service.checkProof(db, { purpose: "verify_existing_email", userId: user.id, token: verify.token }))
    .toEqual({ userId: user.id, credentialVersion: 0 });
  await db.user.update({ where: { id: user.id }, data: { normalizedEmail: email() } });
  expect(await consume({ purpose: "verify_existing_email", userId: user.id, token: verify.token })).toBeNull();
  await db.user.update({ where: { id: user.id }, data: { normalizedEmail: user.normalizedEmail, credentialVersion: { increment: 1 } } });
  expect(await consume({ purpose: "password_reset", token: reset.token })).toBeNull();
  expect(await db.$transaction(tx => service.createIntake(tx, { purpose: "verify_existing_email",
    userId: user.id, credentialVersion: 0, email: user.normalizedEmail }))).toBeNull();
});

it("suppresses ineligible and superseded reset intake and refuses disabled or ineligible proof completion", async () => {
  const user = await addAccount();
  const reset = await issued({ purpose: "password_reset", email: user.normalizedEmail });
  const pending = await intake({ purpose: "password_reset", email: user.normalizedEmail });
  await db.$executeRaw`UPDATE users SET credential_changed_at=clock_timestamp(), credential_version=1 WHERE id=${user.id}::uuid`;
  expect(await issue(pending.id)).toBeNull();
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "suppressed", recipientCiphertext: null });
  expect(await consume({ purpose: "password_reset", token: reset.token })).toBeNull();

  const second = await addAccount();
  const proof = await issued({ purpose: "password_reset", email: second.normalizedEmail });
  await db.user.update({ where: { id: second.id }, data: { disabledAt: new Date() } });
  expect(await consume({ purpose: "password_reset", token: proof.token })).toBeNull();
  await db.user.update({ where: { id: second.id }, data: { disabledAt: null, platformAdmin: true } });
  expect(await consume({ purpose: "password_reset", token: proof.token })).toBeNull();
  const ineligible = await intake({ purpose: "password_reset", email: second.normalizedEmail });
  expect(await issue(ineligible.id)).toBeNull();
});

it("rechecks credential version after waiting for the user lock", async () => {
  const account = await addAccount();
  const proof = await issued({ purpose: "password_reset", email: account.normalizedEmail });
  let competing: ReturnType<typeof consume> | undefined;
  await db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.user.update({ where: { id: account.id }, data: { credentialVersion: { increment: 1 } } });
    competing = consume({ purpose: "password_reset", token: proof.token });
    await expectBlockedBy(tx, pid);
    await tx.$queryRaw`SELECT id FROM identity_challenges WHERE id=${proof.id}::uuid FOR UPDATE NOWAIT`;
  });
  expect(await competing).toBeNull();
});

it("consumes a proof once across concurrent transactions and rolls back with the caller", async () => {
  const recipient = email();
  const proof = await issued({ purpose: "registration", email: recipient });
  const input = { purpose: "registration", token: proof.token } as const;
  const rollback = new Error("Synthetic downstream failure.");
  await expect(db.$transaction(async tx => {
    expect(await service.consumeProof(tx, input)).toMatchObject({ id: proof.id });
    throw rollback;
  })).rejects.toBe(rollback);
  const attempts = await Promise.all(Array.from({ length: 6 }, () => consume(input)));
  expect(attempts.filter(Boolean)).toEqual([{ id: proof.id, email: recipient }]);
});

it("rejects proof that expires while its row is locked, then permits explicit invalidation", async () => {
  const short = createIdentityChallenges(createIdentityChallengePolicy({ registrationTtlSeconds: 3 }), secrets);
  const proof = await issued({ purpose: "registration", email: email() }, short);
  let competing: ReturnType<typeof consume> | undefined;
  await db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.$queryRaw`SELECT id FROM identity_challenges WHERE id=${proof.id}::uuid FOR UPDATE`;
    competing = consume({ purpose: "registration", token: proof.token });
    await expectBlockedBy(tx, pid);
    await tx.$executeRaw`SELECT pg_sleep_until(${proof.expiresAt}::timestamptz + interval '10 milliseconds')`;
  }, { timeout: 7000 });
  expect(await competing).toBeNull();
  expect(await db.$transaction(tx => service.invalidateChallenge(tx, proof.id, { purpose: "registration" }))).toBe(true);
  expect(await db.$transaction(tx => service.invalidateChallenge(tx, proof.id, { purpose: "registration" }))).toBe(false);
  expect(await service.checkProof(db, { purpose: "registration", token: proof.token })).toBeNull();
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({
    invalidatedAt: expect.any(Date), consumedAt: null, tokenDigest: null, recipientCiphertext: null,
  });
}, 10_000);

it("expires intake with the database clock and clears its private fields without issuing proof", async () => {
  const recipient = email(), id = randomUUID(), now = await identityDatabaseTime(db);
  await db.$transaction(async tx => {
    const key = secrets.recipientFingerprint(recipient);
    await lockIdentityRecipient(tx, key);
    await tx.identityEmailRequest.create({ data: {
      id, purpose: "registration", requestId: randomUUID(), createdAt: new Date(now.getTime() - 2000),
      expiresAt: new Date(now.getTime() - 1000), ...key,
      ...secrets.encryptRecipient({ kind: "intake", id, purpose: "registration" }, recipient),
    } });
  });
  expect(await db.$transaction(tx => expireIdentityRequest(tx, id))).toBe(true);
  expect(await issue(id)).toBeNull();
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
    status: "expired", recipientFingerprint: null, recipientCiphertext: null, userId: null, credentialVersion: null,
  });
});

it("serializes duplicate and concurrent issuance while preserving earlier usable proofs on resend", async () => {
  const recipient = email();
  const requests = await Promise.all(Array.from({ length: 4 }, () => intake({ purpose: "registration", email: recipient })));
  const competing = await Promise.all([...requests, requests[0]].map(request => issue(request.id)));
  expect(competing.filter(Boolean)).toHaveLength(1);
  const proof = competing.find(row => row !== null)!;
  expect(await service.checkProof(db, { purpose: "registration", token: proof.token })).toEqual({ email: recipient });
  expect(await db.identityChallenge.count({ where: { intakeId: { in: requests.map(row => row.id) } } })).toBe(1);

  const previous = { purpose: "registration", email: email() } as const;
  const older = await historicalProof(previous, 120);
  await issued(previous);
  expect(await service.checkProof(db, { purpose: "registration", token: older.token })).toEqual({ email: previous.email });
});

it("enforces live, rolling hourly and rolling daily quotas without charging an old reservation outside its window", async () => {
  const cap = createIdentityChallenges(createIdentityChallengePolicy({ reservationsPerRecipientHour: 10, reservationsPerRecipientDay: 10 }), secrets);
  const live = { purpose: "registration", email: email() } as const;
  const first = await historicalProof(live, 100);
  for (const age of [110, 120]) await historicalProof(live, age);
  expect(await issue((await intake(live)).id, cap)).toBeNull();
  expect(await db.$transaction(tx => service.invalidateChallenge(tx, first.id, { purpose: "registration" }))).toBe(true);
  expect(await issue((await intake(live)).id, cap)).not.toBeNull();

  const account = await addAccount();
  const reset = { purpose: "password_reset", email: account.normalizedEmail } as const;
  const verification = { purpose: "verify_existing_email", email: account.normalizedEmail,
    userId: account.id, credentialVersion: 0 } as const;
  await historicalProof(reset, 100, account.id);
  await historicalProof(reset, 110, account.id);
  await historicalProof(verification, 120, account.id);
  expect(await issue((await intake(verification)).id)).toBeNull();

  const daily = { purpose: "registration", email: email() } as const;
  await historicalProof(daily, 25 * 3600);
  for (let index = 0; index < 5; index++) await historicalProof(daily, 2 * 3600);
  await issued(daily);
  expect(await issue((await intake(daily)).id)).toBeNull();
});

it("enforces intake scope, unique proof digests and terminal transitions in PostgreSQL", async () => {
  const recipient = email();
  const request = await intake({ purpose: "registration", email: recipient });
  await expect(db.$executeRaw`UPDATE identity_email_requests SET status='processed' WHERE id=${request.id}::uuid`)
    .rejects.toThrow("Invalid identity email request transition");
  await expect(db.$executeRaw`INSERT INTO identity_email_requests (purpose, request_id, created_at, expires_at)
    VALUES ('verify_existing_email', ${randomUUID()}::uuid, now(), now()+interval '1 hour')`).rejects.toThrow("identity_email_requests_data");
  await expect(db.$transaction(async tx => {
    const key = secrets.recipientFingerprint(email());
    await lockIdentityRecipient(tx, key);
    const id = randomUUID(), now = await identityDatabaseTime(tx);
    await tx.identityChallenge.create({ data: {
      id, intakeId: request.id, purpose: "registration", ...key, issuedAt: now, expiresAt: new Date(now.getTime() + 600_000),
      tokenDigest: identityTokenDigest("registration", opaqueToken()),
      ...secrets.encryptRecipient({ kind: "challenge", id, purpose: "registration" }, recipient),
    } });
  })).rejects.toThrow("Invalid identity challenge intake scope");
  const account = await addAccount();
  const verification = await intake({ purpose: "verify_existing_email", email: account.normalizedEmail,
    userId: account.id, credentialVersion: 0 });
  await expect(db.$transaction(async tx => {
    const key = secrets.recipientFingerprint(account.normalizedEmail);
    await lockIdentityRecipient(tx, key);
    const now = await identityDatabaseTime(tx);
    await tx.identityChallenge.create({ data: {
      intakeId: verification.id, purpose: "verify_existing_email", ...key, issuedAt: now, expiresAt: new Date(now.getTime() + 600_000),
      userId: account.id, credentialVersion: 1, tokenDigest: identityTokenDigest("verify_existing_email", opaqueToken()),
    } });
  })).rejects.toThrow("Invalid identity challenge intake scope");
  const proof = await historicalProof({ purpose: "registration", email: recipient }, 100);
  await expect(historicalProof({ purpose: "registration", email: recipient }, 105, undefined, proof.token)).rejects.toThrow("Unique constraint");
  expect(await consume({ purpose: "registration", token: proof.token })).not.toBeNull();
  await expect(db.$executeRaw`UPDATE identity_challenges SET invalidated_at=clock_timestamp(),
    consumed_at=NULL WHERE id=${proof.id}::uuid`).rejects.toThrow("Invalid identity challenge transition");
  await expect(db.$executeRaw`UPDATE identity_challenges SET recipient_fingerprint=NULL,
    fingerprint_key_version=NULL WHERE id=${proof.id}::uuid`).rejects.toThrow("Invalid identity challenge transition");
});
