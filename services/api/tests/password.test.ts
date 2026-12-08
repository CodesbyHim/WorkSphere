import { expect, it } from "vitest";
import { hashPassword, PasswordPolicyError, verifyPassword } from "../src/identity/password.js";

const password = "synthetic-secret-15";

it("hashes and verifies a password using the required Argon2id costs", async () => {
  const digest = await hashPassword(password);
  expect(digest).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  expect(digest).not.toContain(password);
  expect(await verifyPassword(digest, password)).toBe(true);
  expect(await verifyPassword(digest, "different-secret-15")).toBe(false);
});

it("generates an independent random salt for every hash", async () => {
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first.split("$")[4]).not.toBe(second.split("$")[4]);
  expect(first).not.toBe(second);
});

it("accepts the inclusive password length boundaries without normalization", async () => {
  expect(await verifyPassword(await hashPassword("a".repeat(15)), "a".repeat(15))).toBe(true);
  expect(await verifyPassword(await hashPassword("A".repeat(128)), "A".repeat(128))).toBe(true);
  const distinct = await hashPassword("  Case Sensitive!  ");
  expect(await verifyPassword(distinct, "case sensitive!  ")).toBe(false);
  expect(await verifyPassword(distinct, "Case Sensitive!  ")).toBe(false);
});

it.each(["a".repeat(14), "a".repeat(129)])("rejects out-of-policy length", async (value) => {
  await expect(hashPassword(value)).rejects.toBeInstanceOf(PasswordPolicyError);
});

it("fails safely on malformed or excessive-cost hashes", async () => {
  expect(await verifyPassword("!", password)).toBe(false);
  expect(await verifyPassword("$argon2id$v=19$m=999999,t=2,p=1$bad$bad", password)).toBe(false);
  const digest = await hashPassword(password);
  expect(await verifyPassword(digest.replace("m=19456", "m=999999"), password)).toBe(false);
  expect(await verifyPassword(digest.replace("$argon2id$", "$argon2i$"), password)).toBe(false);
});
