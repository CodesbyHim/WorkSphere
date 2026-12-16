import { createPostgresPool } from "./dependencies/postgres.js";
import { dispatcherEnvironment } from "./outbox/config.js";
import { createDispatcher } from "./outbox/dispatcher.js";
import { createOutboxQueue } from "./outbox/queue.js";
import { createOutboxRepository } from "./outbox/repository.js";
import { emailQueueName, webhookQueueName, attachmentQueueName } from "./outbox/contract.js";
import { operationalLog } from "./observability.js";

async function main() {
  const parsed = dispatcherEnvironment.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join("."));
    console.error(`Invalid dispatcher environment variables (${fields.join(", ")}).`);
    process.exitCode = 1;
    return;
  }

  const config = parsed.data;
  const pool = createPostgresPool(config, 2);
  const queue = createOutboxQueue(config);
  const emailQueue = createOutboxQueue(config, emailQueueName);
  const webhookQueue = createOutboxQueue(config, webhookQueueName);
  const attachmentQueue = createOutboxQueue(config, attachmentQueueName);
  const dispatcher = createDispatcher(config, createOutboxRepository(pool), queue,
    (code, eventId) => operationalLog(code, "warn", { component: "outbox-dispatcher", outcome: "failure", eventId }), emailQueue, webhookQueue, attachmentQueue);
  const stop = new AbortController();
  let deadline: NodeJS.Timeout | undefined;

  function shutdown() {
    if (stop.signal.aborted) return;
    stop.abort();
    deadline = setTimeout(() => {
      operationalLog("worker.shutdown.deadline", "error", { component: "outbox-dispatcher", errorCode: "SHUTDOWN_DEADLINE" });
      process.exit(1);
    }, 10_000).unref();
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);

  await pool.query("SELECT 1");
  operationalLog("worker.started", "info", { component: "outbox-dispatcher" });
  try {
    await dispatcher.run(stop.signal);
  } finally {
    const results = await Promise.allSettled([queue.close(), emailQueue.close(), webhookQueue.close(), attachmentQueue.close(), pool.end()]);
    clearTimeout(deadline);
    if (results.some(result => result.status === "rejected")) {
      operationalLog("worker.cleanup.failed", "error", { component: "outbox-dispatcher", errorCode: "CLEANUP_FAILED" });
      process.exitCode = 1;
    } else {
      operationalLog("worker.stopped", "info", { component: "outbox-dispatcher" });
    }
  }
}

void main().catch(() => {
  operationalLog("worker.failed", "error", { component: "outbox-dispatcher", errorCode: "DISPATCHER_FAILED" });
  process.exitCode = 1;
});
