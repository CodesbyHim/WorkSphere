import { expect, it } from "vitest";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { canonicalIdentityRecipient, createIdentityChallengeSecrets, identityTokenDigest } from "../src/identity/challenge-secrets.js";
import { opaqueToken } from "../src/identity/tokens.js";

const key = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
const config = {
  fingerprints: { currentVersion: "v2", versions: { v1: key(1), v2: key(2) } },
  encryption: { currentVersion: "v2", versions: { v1: key(3), v2: key(4) } },
};

it("accepts only canonical 32-byte tokens and separates their digests by purpose", () => {
  const token = opaqueToken();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const digests = (["registration", "password_reset", "verify_existing_email"] as const)
    .map(purpose => identityTokenDigest(purpose, token)?.toString("hex"));
  expect(new Set(digests).size).toBe(3);
  expect(digests.every(digest => digest?.length === 64)).toBe(true);
  for (const invalid of [token + "=", token + "\n", "A".repeat(42) + "B", "A".repeat(42), "+" + token.slice(1)]) {
    expect(identityTokenDigest("registration", invalid)).toBeUndefined();
  }
});

it("canonicalizes recipients without interpreting email aliases and separates HMAC contexts", () => {
  const secrets = createIdentityChallengeSecrets(config);
  const email = canonicalIdentityRecipient("  Example.Name+tag@EXAMPLE.TEST  ");
  expect(email).toBe("example.name+tag@example.test");
  expect(canonicalIdentityRecipient("a b@example.test")).toBeUndefined();
  expect(canonicalIdentityRecipient("a@invalid")).toBeUndefined();
  const stored = secrets.recipientFingerprint(email!);
  expect(stored.fingerprintKeyVersion).toBe("v2");
  expect(stored.recipientFingerprint).toHaveLength(32);
  expect(secrets.recipientFingerprint(email!, "v1").recipientFingerprint).not.toEqual(stored.recipientFingerprint);
  expect(secrets.admissionFingerprint("recipient", email!)).not.toBe(stored.recipientFingerprint.toString("hex"));
  expect(secrets.admissionFingerprint("peer", email!)).not.toBe(secrets.admissionFingerprint("recipient", email!));
});

it("binds encrypted recipient data to the context, purpose and row and supports retained key versions", () => {
  const old = createIdentityChallengeSecrets({ ...config, encryption: { ...config.encryption, currentVersion: "v1" } });
  const secrets = createIdentityChallengeSecrets(config);
  const scope = { kind: "intake", purpose: "registration", id: "synthetic-row" } as const;
  const email = "recipient@example.test";
  const ciphertext = old.encryptRecipient(scope, email);
  expect(ciphertext.encryptionKeyVersion).toBe("v1");
  expect(Buffer.from(ciphertext.recipientCiphertext).includes(email)).toBe(false);
  expect(secrets.decryptRecipient(scope, ciphertext)).toBe(email);
  expect(secrets.encryptRecipient(scope, email).recipientNonce).not.toEqual(secrets.encryptRecipient(scope, email).recipientNonce);
  for (const changed of [{ ...scope, kind: "challenge" }, { ...scope, purpose: "password_reset" }, { ...scope, id: "other" }] as const) {
    expect(() => secrets.decryptRecipient(changed, ciphertext)).toThrow(/^Identity recipient data unavailable\.$/);
  }
  const tampered = Buffer.from(ciphertext.recipientCiphertext);
  tampered[0] ^= 1;
  expect(() => secrets.decryptRecipient(scope, { ...ciphertext, recipientCiphertext: tampered })).toThrow(/^Identity recipient data unavailable\.$/);
});

it("requires separate provisioned keys and applies bounded configurable defaults", () => {
  expect(() => createIdentityChallengeSecrets({ ...config, encryption: config.fingerprints })).toThrow("must be distinct");
  expect(() => createIdentityChallengeSecrets({ ...config, encryption: { currentVersion: "missing", versions: {} } })).toThrow("Invalid identity key");
  expect(createIdentityChallengePolicy()).toMatchObject({
    registrationTtlSeconds: 3600, resetTtlSeconds: 1800, verificationTtlSeconds: 3600, intakeTtlSeconds: 600,
    resendCooldownSeconds: 90, livePerPurpose: 3, reservationsPerRecipientHour: 3, reservationsPerRecipientDay: 6,
    intakePerPeerMinute: 10, intakePerPeerHour: 30, intakePerDeploymentMinute: 120, intakePerRecipientHour: 6,
    reservationsPerDeploymentMinute: 30, reservationsPerDeploymentDay: 500, proofPerPeerMinute: 20,
    completionsPerTokenQuarterHour: 5, proofPerSubjectQuarterHour: 6, passwordWorkPerDeploymentMinute: 20, confirmationsPerAccountQuarterHour: 5,
  });
  expect(createIdentityChallengePolicy({ resendCooldownSeconds: 15 }).resendCooldownSeconds).toBe(15);
  expect(() => createIdentityChallengePolicy({ livePerPurpose: 0 })).toThrow();
});
