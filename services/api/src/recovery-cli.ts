import { Pool } from "pg";
import { z } from "zod";
import { postgresEnvironment } from "./config/env.js";
import { createPostgresPool } from "./dependencies/postgres.js";
import { createRecoveryService, RecoveryRejected } from "./recovery/service.js";
import { operationalLog } from "./observability.js";

const argumentsSchema = z.tuple([
  z.enum(["inspect", "recover"]),
  z.enum(["notification", "reminder", "attachment", "webhook", "analytics"]),
  z.uuid(),
  z.string().optional(),
  z.string().optional(),
]);

async function main() {
  const rawArgs = process.argv.slice(2);
  const summary = rawArgs.length === 1 && rawArgs[0] === "summary";
  let recoveryArgs: z.infer<typeof argumentsSchema> | undefined;
  if (!summary) {
    const args = argumentsSchema.safeParse(rawArgs);
    if (!args.success || (args.data[0] === "recover" &&
      (args.data[3] !== "--confirm" || !args.data[4])) ||
      (args.data[0] === "inspect" && (args.data[3] || args.data[4]))) {
      throw new RecoveryRejected("USAGE: summary | inspect FAMILY JOB_ID | recover FAMILY JOB_ID --confirm REFERENCE");
    }
    recoveryArgs = args.data;
  }
  const environment = postgresEnvironment.safeParse(process.env);
  if (!environment.success) throw new RecoveryRejected("INVALID_DATABASE_CONFIGURATION");
  const pool: Pool = createPostgresPool(environment.data, 1);
  try {
    const service = createRecoveryService(pool);
    const command = summary ? "summary" : recoveryArgs![0];
    const result = summary ? await service.summary() : recoveryArgs![0] === "inspect"
      ? await service.inspect(recoveryArgs![1], recoveryArgs![2])
      : await service.recover(recoveryArgs![1], recoveryArgs![2], recoveryArgs![4]!);
    operationalLog("job.recovery.operation","info",{component:"recovery-cli",operation:command,
      family:summary ? undefined : recoveryArgs![1],jobId:summary ? undefined : recoveryArgs![2],
      outcome:"success",requestId:result && typeof result === "object" && "requestId" in result ? result.requestId : undefined},process.stderr);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally { await pool.end(); }
}
main().catch(error => {
  const errorCode = error instanceof RecoveryRejected ? error.code : "RECOVERY_UNAVAILABLE";
  operationalLog("job.recovery.operation","error",{component:"recovery-cli",outcome:"failure",errorCode},process.stderr);
  process.stderr.write(`${errorCode}\n`);
  process.exitCode = 1;
});
