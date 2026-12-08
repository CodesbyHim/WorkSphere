import { expect, it } from "vitest";
import { AuthenticationError, createCredentialService } from "../src/identity/credentials.js";
import type { CredentialRecord, IdentityRepository } from "../src/identity/identity.repository.js";
import { normalizeEmail } from "../src/identity/email.js";
import { hashPassword } from "../src/identity/password.js";

const password = "synthetic-secret-15";
const identity: Omit<CredentialRecord, "passwordHash"> = {
  id: "synthetic-user", normalizedEmail: "case@example.test", displayName: "Synthetic User",
  platformAdmin: false, disabledAt: null,
};

it("normalizes email by trimming and lowercasing", () => {
  expect(normalizeEmail("  CaSe@Example.Test\t")).toBe("case@example.test");
});

it("verifies credentials and returns only safe identity fields", async () => {
  let searched = "";
  const record = { ...identity, passwordHash: await hashPassword(password) };
  const repository: IdentityRepository = { findByEmail: async (email) => {
    searched = email;
    return record;
  } };
  const result = await createCredentialService(repository).verifyCredentials("  CASE@Example.Test ", password);
  expect(searched).toBe(identity.normalizedEmail);
  expect(result).toEqual({ id: identity.id, normalizedEmail: identity.normalizedEmail,
    displayName: identity.displayName, platformAdmin: false });
  expect(result).not.toHaveProperty("passwordHash");
  expect(result).not.toHaveProperty("disabledAt");
});

it("returns the same generic failure for wrong, unknown and disabled accounts", async () => {
  const record = { ...identity, passwordHash: await hashPassword(password) };
  for (const candidate of [
    { user: record, password: "different-secret-15" },
    { user: null, password },
    { user: { ...record, disabledAt: new Date() }, password },
    { user: { ...record, passwordHash: "!" }, password },
  ]) {
    const service = createCredentialService({ findByEmail: async () => candidate.user });
    await expect(service.verifyCredentials("case@example.test", candidate.password))
      .rejects.toEqual(new AuthenticationError());
  }
});

it("rejects malformed and oversized input before querying", async () => {
  let calls = 0;
  const service = createCredentialService({ findByEmail: async () => { calls++; return null; } });
  await expect(service.verifyCredentials("case@example.test", "short"))
    .rejects.toEqual(new AuthenticationError());
  await expect(service.verifyCredentials("x".repeat(321), password))
    .rejects.toEqual(new AuthenticationError());
  expect(calls).toBe(0);
});
