import { Worker } from "bullmq";
import { setTimeout as sleep } from "node:timers/promises";
import { createPostgresPool } from "./dependencies/postgres.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { webhookQueueName } from "./outbox/contract.js";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createWebhookRepository } from "./email/webhooks.js";

async function main() {
  const base = dispatcherEnvironment.safeParse(process.env);
  const parsed = parseIntegrationEnvironment(process.env);
  if (!base.success || !parsed.success || parsed.data.EMAIL_PROVIDER !== "resend") throw new Error("WEBHOOK_CONFIGURATION_INVALID");
  const pool = createPostgresPool(base.data, 3);
  const repository = createWebhookRepository(pool, parsed.data);
  const stop = new AbortController();
  const worker = new Worker(webhookQueueName, async job => {
    try { await repository.process(job); }
    catch { throw new Error("WEBHOOK_PROCESSING_FAILED"); }
  }, { autorun: false, concurrency: 2, lockDuration: 60_000, maxStalledCount: 1,
    connection: { host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
      maxRetriesPerRequest: null, connectTimeout: 1_000,
      retryStrategy: attempt => Math.min(5_000, attempt * 1_000) } });
  worker.on("error", () => console.warn("WEBHOOK_QUEUE_ERROR"));
  worker.on("failed", () => console.warn("WEBHOOK_JOB_FAILED"));
  let deadline: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => { console.error("WEBHOOK_SHUTDOWN_DEADLINE"); process.exit(1); }, 25_000).unref();
    void worker.close().catch(() => {});
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      await repository.reconcile().catch(() => console.warn("WEBHOOK_RECONCILE_FAILED"));
      await repository.retain().catch(() => console.warn("WEBHOOK_RETENTION_FAILED"));
      await sleep(30_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  await worker.waitUntilReady();
  console.log("WEBHOOK_WORKER_STARTED");
  try { await worker.run(); }
  finally {
    shutdown(); await sweep; await worker.close(); await pool.end(); clearTimeout(deadline);
    process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); process.off("SIGBREAK", shutdown);
  }
}
void main().catch(() => { console.error("WEBHOOK_WORKER_FAILED"); process.exitCode = 1; });
