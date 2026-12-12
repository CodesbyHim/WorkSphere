import { randomBytes } from "node:crypto";
import { argon2id, hash, verify } from "argon2";

export const PASSWORD_MIN_LENGTH = 15;
export const PASSWORD_MAX_LENGTH = 128;
const MEMORY_COST = 19_456;
const TIME_COST = 2;
const PARALLELISM = 1;
const MAX_ACTIVE_VERIFICATIONS = 2;
const MAX_WAITING_VERIFICATIONS = 16;

// Bound parameters encoded in a stored hash before passing them to native code.
const verifierFormat = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]{22,86})\$([A-Za-z0-9+/]{22,86})$/;
let activeVerifications = 0;
const waitingVerifications: Array<() => void> = [];

export class PasswordPolicyError extends Error {
  constructor() { super("Password must contain 15 to 128 characters."); }
}

export class PasswordVerificationBusyError extends Error {
  constructor() { super("Password verification capacity exceeded."); }
}

export function isValidPasswordLength(password: string): boolean {
  if (password.length > PASSWORD_MAX_LENGTH * 2) return false;
  const length = Array.from(password).length;
  return length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH;
}

export async function hashPassword(password: string): Promise<string> {
  if (!isValidPasswordLength(password)) throw new PasswordPolicyError();
  await acquirePasswordSlot();
  try {
    return await hash(password, {
      type: argon2id, memoryCost: MEMORY_COST, timeCost: TIME_COST,
      parallelism: PARALLELISM, salt: randomBytes(16),
    });
  } finally {
    releasePasswordSlot();
  }
}

function hasBoundedParameters(encodedHash: string): boolean {
  const match = verifierFormat.exec(encodedHash);
  if (!match) return false;
  const [, memory, time, parallelism] = match;
  return Number(memory) >= MEMORY_COST && Number(memory) <= 65_536
    && Number(time) >= TIME_COST && Number(time) <= 4
    && Number(parallelism) >= 1 && Number(parallelism) <= 2;
}

async function acquirePasswordSlot(): Promise<void> {
  if (activeVerifications < MAX_ACTIVE_VERIFICATIONS) {
    activeVerifications++;
    return;
  }
  if (waitingVerifications.length >= MAX_WAITING_VERIFICATIONS) throw new PasswordVerificationBusyError();
  await new Promise<void>((resolve) => waitingVerifications.push(resolve));
}

function releasePasswordSlot(): void {
  const next = waitingVerifications.shift();
  if (next) next();
  else activeVerifications--;
}

export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  if (!isValidPasswordLength(password) || !hasBoundedParameters(encodedHash)) return false;
  await acquirePasswordSlot();
  try {
    return await verify(encodedHash, password);
  } catch {
    // Corrupt stored verifiers cannot authenticate and must never leak native errors.
    return false;
  } finally {
    releasePasswordSlot();
  }
}
