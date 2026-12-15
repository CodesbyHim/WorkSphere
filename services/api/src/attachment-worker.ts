import { Worker } from "bullmq";
import { setTimeout as sleep } from "node:timers/promises";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createPostgresPool } from "./dependencies/postgres.js";
import { createAttachmentCleanup } from "./attachments/cleanup.js";
import { createObjectStorage } from "./attachments/storage.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { attachmentQueueName } from "./outbox/contract.js";

async function main() {
  const base = dispatcherEnvironment.safeParse(process.env);
  const parsed = parseIntegrationEnvironment(process.env);
  if (!base.success || !parsed.success || parsed.data.OBJECT_STORAGE_PROVIDER === "disabled")
    throw new Error("ATTACHMENT_CONFIGURATION_INVALID");
  const pool = createPostgresPool(base.data, 3);
  const storage = createObjectStorage(parsed.data)!;
  const cleanup = createAttachmentCleanup(pool, storage, base.data.OUTBOX_MAX_ATTEMPTS);
  const stop = new AbortController();
  const worker = new Worker(attachmentQueueName, async job => {
    try { await cleanup.process(job); }
    catch { throw new Error("ATTACHMENT_PROCESSING_FAILED"); }
  }, { autorun: false, concurrency: 2, lockDuration: 60_000, maxStalledCount: 1,
    connection: { host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
      maxRetriesPerRequest: null, connectTimeout: 1_000,
      retryStrategy: attempt => Math.min(5_000, attempt * 1_000) } });
  worker.on("error", () => console.warn("ATTACHMENT_QUEUE_ERROR"));
  worker.on("failed", () => console.warn("ATTACHMENT_JOB_FAILED"));
  let deadline: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => { console.error("ATTACHMENT_SHUTDOWN_DEADLINE"); process.exit(1); }, 25_000).unref();
    void worker.close().catch(() => {});
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      await cleanup.reconcile().catch(() => console.warn("ATTACHMENT_RECONCILE_FAILED"));
      await cleanup.sweepOrphans().catch(() => console.warn("ATTACHMENT_ORPHAN_SWEEP_FAILED"));
      await sleep(30_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  await worker.waitUntilReady();
  console.log("ATTACHMENT_WORKER_STARTED");
  try { await worker.run(); }
  finally {
    shutdown(); await sweep; await worker.close(); storage.close(); await pool.end(); clearTimeout(deadline);
    process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); process.off("SIGBREAK", shutdown);
  }
}
void main().catch(() => { console.error("ATTACHMENT_WORKER_FAILED"); process.exitCode = 1; });
