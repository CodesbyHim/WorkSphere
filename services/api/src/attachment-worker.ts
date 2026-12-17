import { Worker } from "bullmq";
import { setTimeout as sleep } from "node:timers/promises";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createPostgresPool } from "./dependencies/postgres.js";
import { createAttachmentCleanup } from "./attachments/cleanup.js";
import { createObjectStorage } from "./attachments/storage.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { attachmentQueueName } from "./outbox/contract.js";
import { operationalLog } from "./observability.js";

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
    try { const started=process.hrtime.bigint(); await cleanup.process(job); operationalLog("job.completed","info",{component:"attachment-worker",jobId:job.id,durationMs:Number(process.hrtime.bigint()-started)/1_000_000,outcome:"success"}); }
    catch { throw new Error("ATTACHMENT_PROCESSING_FAILED"); }
  }, { autorun: false, concurrency: 2, lockDuration: 60_000, maxStalledCount: 1,
    connection: { host: base.data.REDIS_HOST, port: base.data.REDIS_PORT, password: base.data.REDIS_PASSWORD,
      maxRetriesPerRequest: null, connectTimeout: 1_000,
      retryStrategy: attempt => Math.min(5_000, attempt * 1_000) } });
  worker.on("error", () => operationalLog("queue.failed","error",{component:"attachment-worker",errorCode:"QUEUE_ERROR",outcome:"failure"}));
  worker.on("failed", (job, error) => operationalLog("job.failed","warn",{component:"attachment-worker",jobId:job?.id,attemptsMade:job?.attemptsMade,errorCode:error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "ATTACHMENT_PROCESSING_FAILED",outcome:"failure"}));
  let deadline: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => { operationalLog("worker.shutdown.deadline","error",{component:"attachment-worker",errorCode:"SHUTDOWN_DEADLINE"}); process.exit(1); }, 25_000).unref();
    void worker.close().catch(() => {});
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      await cleanup.reconcile().catch(() => operationalLog("ATTACHMENT_RECONCILE_FAILED","warn",{component:"attachment-worker",outcome:"failure"}));
      await cleanup.sweepOrphans().catch(() => operationalLog("ATTACHMENT_ORPHAN_SWEEP_FAILED","warn",{component:"attachment-worker",outcome:"failure"}));
      await sleep(30_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  await worker.waitUntilReady();
  operationalLog("worker.started","info",{component:"attachment-worker"});
  try { await worker.run(); }
  finally {
    shutdown(); await sweep; await worker.close(); storage.close(); await pool.end(); clearTimeout(deadline);
    process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); process.off("SIGBREAK", shutdown);
  }
}
void main().catch(() => { console.error("ATTACHMENT_WORKER_FAILED"); process.exitCode = 1; });
