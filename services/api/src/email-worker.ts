import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { PrismaPg } from "@prisma/adapter-pg";
import { setTimeout as sleep } from "node:timers/promises";
import { createPostgresPool } from "./dependencies/postgres.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { emailQueueName } from "./outbox/contract.js";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createEmailRepository } from "./email/repository.js";
import { createMailpitProvider } from "./email/mailpit.js";
import { createResendProvider } from "./email/resend.js";
import { operationalLog } from "./observability.js";
import { PrismaClient } from "./generated/prisma/client.js";
import { createIdentityEmailRuntime, readIdentityEmailSettings } from "./email/identity-intake.js";
import { createProviderAdmission } from "./email/provider-admission.js";
import { createIdentityAdmission } from "./identity/challenge-admission.js";
import { createIdentityChallengePolicy } from "./identity/challenge-policy.js";

async function main() {
  const base = dispatcherEnvironment.safeParse(process.env);
  const parsed = parseIntegrationEnvironment(process.env);
  if (!base.success || !parsed.success || parsed.data.EMAIL_PROVIDER === "disabled") throw new Error("EMAIL_CONFIGURATION_INVALID");
  const config = parsed.data;
  const pool = createPostgresPool(base.data, 3);
  const provider = config.EMAIL_PROVIDER === "mailpit"
    ? createMailpitProvider(config.MAILPIT_HOST, config.MAILPIT_PORT, config.EMAIL_API_TIMEOUT_MS)
    : createResendProvider(config.RESEND_API_KEY!, config.EMAIL_API_TIMEOUT_MS);
  const settings = readIdentityEmailSettings(process.env);
  const prisma = settings ? new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) }) : undefined;
  const admissionRedis = new Redis({
    host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
    lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 1000,
    connectTimeout: 1000, retryStrategy: attempt => Math.min(5000, attempt * 1000),
  });
  admissionRedis.on("error", () => {});
  const ensureReady = async () => { await admissionRedis.ping(); };
  const identity = settings && prisma ? createIdentityEmailRuntime(prisma, config, settings,
    createIdentityAdmission(admissionRedis, ensureReady, createIdentityChallengePolicy(), settings.secrets).admitDeliveryReservation) : undefined;
  const repository = createEmailRepository(pool, config, provider, {
    identity, admitProviderAttempt: createProviderAdmission(admissionRedis, config.EMAIL_PROVIDER === "mailpit" ? "mailpit" : "resend", ensureReady),
  });
  if (process.argv.includes("--rotate-secrets")) {
    try { await repository.sweep(); while (await repository.rotateSecrets()) { /* bounded transactions */ } }
    finally { admissionRedis.disconnect(); await prisma?.$disconnect(); await pool.end(); }
    console.log("EMAIL_SECRET_ROTATION_COMPLETED");
    return;
  }
  const stop = new AbortController();
  const worker = new Worker(emailQueueName, async job => {
    try {
      const started=process.hrtime.bigint();
      await repository.process(job);
      operationalLog("job.completed","info",{component:"email-worker",jobId:job.id,outcome:"success",durationMs:Number(process.hrtime.bigint()-started)/1_000_000});
    }
    catch { throw new Error("EMAIL_PROCESSING_FAILED"); }
  }, { autorun: false, concurrency: 2, lockDuration: 60_000, maxStalledCount: 1,
    connection: { host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
      maxRetriesPerRequest: null, connectTimeout: 1_000, retryStrategy: attempt => Math.min(5000, attempt * 1000) } });
  worker.on("error", () => operationalLog("queue.failed","error",{component:"email-worker",errorCode:"QUEUE_ERROR",outcome:"failure"}));
  worker.on("failed", (job, error) => operationalLog("job.failed","warn",{component:"email-worker",jobId:job?.id,attemptsMade:job?.attemptsMade,errorCode:error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "EMAIL_PROCESSING_FAILED",outcome:"failure"}));
  let deadline: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => { operationalLog("worker.shutdown.deadline","error",{component:"email-worker",errorCode:"SHUTDOWN_DEADLINE"}); process.exit(1); }, config.EMAIL_API_TIMEOUT_MS + 15_000).unref();
    void worker.close().catch(() => {});
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      await repository.sweep().catch(() => operationalLog("EMAIL_CLEANUP_FAILED","warn",{component:"email-worker",outcome:"failure"}));
      await sleep(30_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  await worker.waitUntilReady();
  await admissionRedis.connect().catch(() => {});
  operationalLog("worker.started","info",{component:"email-worker"});
  try { await worker.run(); }
  finally {
    shutdown(); await sweep; await worker.close(); admissionRedis.disconnect(); await prisma?.$disconnect(); await pool.end(); clearTimeout(deadline);
    process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); process.off("SIGBREAK", shutdown);
  }
}
void main().catch(() => { console.error("EMAIL_WORKER_FAILED"); process.exitCode = 1; });
