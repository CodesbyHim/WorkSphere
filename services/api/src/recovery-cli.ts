import { Pool } from "pg";
import { z } from "zod";
import { postgresEnvironment } from "./config/env.js";
import { createPostgresPool } from "./dependencies/postgres.js";
import { createRecoveryService, RecoveryRejected } from "./recovery/service.js";

const argumentsSchema = z.tuple([
  z.enum(["inspect", "recover"]),
  z.enum(["notification", "reminder", "attachment", "webhook", "analytics"]),
  z.uuid(),
  z.string().optional(),
  z.string().optional(),
]);

async function main() {
  const args = argumentsSchema.safeParse(process.argv.slice(2));
  if (!args.success || (args.data[0] === "recover" &&
    (args.data[3] !== "--confirm" || !args.data[4])) ||
    (args.data[0] === "inspect" && (args.data[3] || args.data[4]))) {
    throw new RecoveryRejected("USAGE: inspect FAMILY JOB_ID | recover FAMILY JOB_ID --confirm REFERENCE");
  }
  const environment = postgresEnvironment.safeParse(process.env);
  if (!environment.success) throw new RecoveryRejected("INVALID_DATABASE_CONFIGURATION");
  const pool: Pool = createPostgresPool(environment.data, 1);
  try {
    const service = createRecoveryService(pool);
    const [command, family, id] = args.data;
    const result = command === "inspect" ? await service.inspect(family, id) :
      await service.recover(family, id, args.data[4]!);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally { await pool.end(); }
}
main().catch(error => {
  process.stderr.write(`${error instanceof RecoveryRejected ? error.code : "RECOVERY_UNAVAILABLE"}\n`);
  process.exitCode = 1;
});
