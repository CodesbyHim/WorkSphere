import type { PrismaClient } from "../generated/prisma/client.js";

export interface CredentialRecord {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
  disabledAt: Date | null;
  passwordHash: string;
}

export interface IdentityRepository {
  findByEmail(normalizedEmail: string): Promise<CredentialRecord | null>;
}

export function createIdentityRepository(prisma: PrismaClient): IdentityRepository {
  return {
    findByEmail: (normalizedEmail) => prisma.user.findUnique({
      where: { normalizedEmail },
      select: { id: true, normalizedEmail: true, displayName: true,
        platformAdmin: true, disabledAt: true, passwordHash: true },
    }),
  };
}
