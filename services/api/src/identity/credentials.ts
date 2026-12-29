import { normalizeEmail } from "./email.js";
import type { IdentityRepository } from "./identity.repository.js";
import { isValidPasswordLength, verifyPassword } from "./password.js";

// Synthetic verifier. A missing account runs the same expensive verification path.
const DUMMY_HASH = "$argon2id$v=19$m=19456,t=2,p=1$c3ludGhldGljLXNhbHQtMDE$Es5Vto9lSYuOBpP35SHka8k6BSL6GhDus3wCHW6hP6g";

export interface SafeIdentity {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
}

export class AuthenticationError extends Error {
  constructor() { super("Invalid credentials."); }
}

export function createCredentialService(repository: IdentityRepository) {
  return {
    async verifyCredentials(email: string, password: string): Promise<{ identity: SafeIdentity; credentialVersion: number }> {
      if (typeof email !== "string" || typeof password !== "string"
        || email.length > 320 || !isValidPasswordLength(password)) throw new AuthenticationError();
      const normalizedEmail = normalizeEmail(email);
      if (!normalizedEmail || normalizedEmail.length > 320) throw new AuthenticationError();
      const user = await repository.findByEmail(normalizedEmail);
      const matches = await verifyPassword(user?.passwordHash ?? DUMMY_HASH, password);
      if (!user || !matches || user.disabledAt !== null) throw new AuthenticationError();
      return {
        identity: {
          id: user.id, normalizedEmail: user.normalizedEmail,
          displayName: user.displayName, platformAdmin: user.platformAdmin,
        },
        credentialVersion: user.credentialVersion,
      };
    },
  };
}
