import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { parseProvisioningInput, provisionProduction, ProductionProvisioningError, validateProductionTarget } from "./production.js";

async function main() {
  if (process.argv.length !== 5 || process.argv[2] !== "--database" || !process.argv[3] ||
      process.argv[4] !== "--confirm-production-provisioning") {
    throw new ProductionProvisioningError("Usage: production-command.js --database NAME --confirm-production-provisioning");
  }
  const expectedDatabase = process.argv[3];
  const url = validateProductionTarget(process.env, expectedDatabase);
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (raw.length > 8192) throw new ProductionProvisioningError("Provisioning input is too large.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new ProductionProvisioningError("Invalid provisioning JSON."); }
  const input = parseProvisioningInput(parsed);
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }) });
  try {
    const id = await provisionProduction(client, input, expectedDatabase);
    console.log(`Evaluation workspace created: ${id}`);
  } finally { await client.$disconnect(); }
}

main().catch(error => {
  console.error(error instanceof ProductionProvisioningError ? error.message :
    "Provisioning failed; no records were committed. Check database state before retrying.");
  process.exitCode = 1;
});
