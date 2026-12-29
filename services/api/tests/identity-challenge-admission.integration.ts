import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createIdentityAdmission } from "../src/identity/challenge-admission.js";
import { createIdentityChallengePolicy, type IdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { opaqueToken } from "../src/identity/tokens.js";

const port = Number(process.env.TEST_REDIS_PORT);
const password = process.env.TEST_REDIS_PASSWORD;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !password) throw new Error("An isolated Redis test target is required.");
const redisOptions = { host: "127.0.0.1", port, password, db: 13, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null };
const redis = new Redis(redisOptions);
const keysPattern = "auth:identity:{identity}:*";
const keys = () => redis.keys(keysPattern);
const secrets = createIdentityChallengeSecrets({
  fingerprints: { currentVersion: "test", versions: { test: Buffer.alloc(32, 7).toString("base64url") } },
  encryption: { currentVersion: "test", versions: { test: Buffer.alloc(32, 8).toString("base64url") } },
});
const admission = (overrides: Partial<IdentityChallengePolicy> = {}) =>
  createIdentityAdmission(redis, async () => { await redis.ping(); }, createIdentityChallengePolicy(overrides), secrets);

beforeAll(async () => { await redis.connect(); });
beforeEach(async () => {
  const previous = await keys();
  if (previous.length) await redis.del(...previous);
});
afterAll(() => { redis.disconnect(); });

it("checks peer, recipient and deployment budgets atomically under concurrent ingress", async () => {
  const gate = admission({ intakePerPeerMinute: 2, intakePerPeerHour: 3, intakePerRecipientHour: 2, intakePerDeploymentMinute: 4 });
  const first = "198.51.100.16", second = "198.51.100.17", email = "ingress@example.test";
  const concurrent = await Promise.all(Array.from({ length: 12 }, () => gate.admitIntake(first, email)));
  expect(concurrent.filter(Boolean)).toHaveLength(2);
  expect(await gate.admitIntake(second, " INGRESS@EXAMPLE.TEST ")).toBe(false);
  expect(await gate.admitIntake(second, "another@example.test")).toBe(true);
  expect(await gate.admitIntake(second, "third@example.test")).toBe(true);
  expect(await gate.admitIntake("198.51.100.19", "fourth@example.test")).toBe(false);
  const names = await keys();
  expect(names.join(" ")).not.toContain(email);
  expect(names.join(" ")).not.toContain(first);
  expect(names.join(" ")).not.toContain(second);
  expect(await redis.get("auth:identity:{identity}:intake:deployment:60")).toBe("4");
  expect(await redis.ttl("auth:identity:{identity}:intake:deployment:60")).toBeGreaterThan(0);
});

it("enforces proof, token, subject, password and deployment reservation budgets", async () => {
  const gate = admission({ proofPerPeerMinute: 2, completionsPerTokenQuarterHour: 1, proofPerSubjectQuarterHour: 1,
    confirmationsPerAccountQuarterHour: 1, passwordWorkPerDeploymentMinute: 2, reservationsPerDeploymentMinute: 2, reservationsPerDeploymentDay: 1 });
  const token = opaqueToken(), account = randomUUID(), other = randomUUID();
  const first = "198.51.100.21", second = "198.51.100.22";
  expect(await gate.admitProof(first, token)).toBe(true);
  expect(await gate.admitProof(second, token)).toBe(false);
  expect(await gate.admitProof(second, opaqueToken())).toBe(true);
  expect(await gate.admitProof(first)).toBe(true);
  expect(await gate.admitProof(first)).toBe(false);
  expect(await gate.admitProofSubject({ userId: account })).toBe(true);
  expect(await gate.admitProofSubject({ userId: account })).toBe(false);
  expect(await gate.admitProofSubject({ email: "subject@example.test" })).toBe(true);
  expect(await gate.admitProofSubject({ email: " SUBJECT@EXAMPLE.TEST " })).toBe(false);
  expect(await gate.admitPasswordWork(account)).toBe(true);
  expect(await gate.admitPasswordWork(account)).toBe(false);
  expect(await gate.admitPasswordWork(other)).toBe(true);
  expect(await gate.admitPasswordWork()).toBe(false);
  expect(await gate.admitDeliveryReservation()).toBe(true);
  expect(await gate.admitDeliveryReservation()).toBe(false);
  expect((await keys()).join(" ")).not.toMatch(new RegExp(`${token}|${account}|subject@example.test`));
});

it("fails closed on a disconnected Redis client and leaves other counters untouched on malformed state", async () => {
  const unavailable = new Redis(redisOptions);
  await unavailable.connect();
  unavailable.disconnect();
  const unavailableGate = createIdentityAdmission(unavailable, async () => { await unavailable.ping(); }, createIdentityChallengePolicy(), secrets);
  await expect(unavailableGate.admitPasswordWork()).rejects.toThrow(/^Identity admission temporarily unavailable\.$/);

  await redis.set("auth:identity:{identity}:reservation:deployment:86400", "1e0", "EX", 60);
  await expect(admission().admitDeliveryReservation()).rejects.toThrow(/^Identity admission temporarily unavailable\.$/);
  expect(await redis.exists("auth:identity:{identity}:reservation:deployment:60")).toBe(0);
});
