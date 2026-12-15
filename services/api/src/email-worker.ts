import { Worker } from "bullmq";
import { setTimeout as sleep } from "node:timers/promises";
import { createPostgresPool } from "./dependencies/postgres.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { emailQueueName } from "./outbox/contract.js";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createEmailRepository } from "./email/repository.js";
import { createMailpitProvider } from "./email/mailpit.js";
import { createResendProvider } from "./email/resend.js";

async function main() {
  const base = dispatcherEnvironment.safeParse(process.env);
  const parsed = parseIntegrationEnvironment(process.env);
  if (!base.success || !parsed.success || parsed.data.EMAIL_PROVIDER === "disabled") throw new Error("EMAIL_CONFIGURATION_INVALID");
  const config = parsed.data;
  const pool = createPostgresPool(base.data, 3);
  const provider = config.EMAIL_PROVIDER === "mailpit"
    ? createMailpitProvider(config.MAILPIT_HOST, config.MAILPIT_PORT, config.EMAIL_API_TIMEOUT_MS)
    : createResendProvider(config.RESEND_API_KEY!, config.EMAIL_API_TIMEOUT_MS);
  const repository = createEmailRepository(pool, config, provider);
  if (process.argv.includes("--rotate-secrets")) {
    try { await repository.sweep(); while (await repository.rotateSecrets()) { /* bounded transactions */ } }
    finally { await pool.end(); }
    console.log("EMAIL_SECRET_ROTATION_COMPLETED");
    return;
  }
  const stop = new AbortController();
  const worker = new Worker(emailQueueName, async job => {
    try { await repository.process(job); }
    catch { throw new Error("EMAIL_PROCESSING_FAILED"); }
  }, { autorun: false, concurrency: 2, lockDuration: 60_000, maxStalledCount: 1,
    connection: { host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
      maxRetriesPerRequest: null, connectTimeout: 1_000, retryStrategy: attempt => Math.min(5000, attempt * 1000) } });
  worker.on("error", () => console.warn("EMAIL_QUEUE_ERROR"));
  worker.on("failed", () => console.warn("EMAIL_JOB_FAILED"));
  let deadline: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => { console.error("EMAIL_SHUTDOWN_DEADLINE"); process.exit(1); }, config.EMAIL_API_TIMEOUT_MS + 15_000).unref();
    void worker.close().catch(() => {});
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      await repository.sweep().catch(() => console.warn("EMAIL_CLEANUP_FAILED"));
      await sleep(30_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  await worker.waitUntilReady();
  console.log("EMAIL_WORKER_STARTED");
  try { await worker.run(); }
  finally {
    shutdown(); await sweep; await worker.close(); await pool.end(); clearTimeout(deadline);
    process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); process.off("SIGBREAK", shutdown);
  }
}
void main().catch(() => { console.error("EMAIL_WORKER_FAILED"); process.exitCode = 1; });
