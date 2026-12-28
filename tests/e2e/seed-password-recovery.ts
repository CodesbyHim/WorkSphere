import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../services/api/src/generated/prisma/client.js";
import { hashPassword } from "../../services/api/src/identity/password.js";
import { localDatabase } from "../../services/api/prisma/targets.js";

async function main() {
  const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
  if (url.port !== process.env.POSTGRES_PORT || url.username !== "worksphere_fixture_writer" || !process.env.E2E_PASSWORD) {
    throw new Error("Expected an isolated recovery fixture target.");
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
  try {
    await db.user.create({ data: {
      normalizedEmail: "recovery-fixture@example.test", displayName: "Recovery Fixture",
      passwordHash: await hashPassword(process.env.E2E_PASSWORD), identityOrigin: "public_registration",
      emailVerifiedAt: new Date(), emailVerificationMethod: "registration", emailRecoveryPolicy: "verified_email",
    } });
  } finally {
    await db.$disconnect();
  }
}

void main().catch(() => { console.error("Could not seed the isolated recovery fixture."); process.exitCode = 1; });
