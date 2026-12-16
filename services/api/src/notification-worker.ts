import { createPostgresPool } from "./dependencies/postgres.js";
import { notificationWorkerEnvironment } from "./outbox/config.js";
import { createNotificationRepository } from "./outbox/notification-repository.js";
import { publishNotificationInvalidations } from "./outbox/notification-invalidation.js";
import { createNotificationWorker } from "./outbox/notification-worker.js";
import { createInvalidationTransport } from "./realtime/transport.js";
import { operationalLog } from "./observability.js";

async function main() {
  const config = notificationWorkerEnvironment.safeParse(process.env);
  if (!config.success) {
    const fields = config.error.issues.map(issue => issue.path.join("."));
    console.error(`Invalid notification worker environment variables (${fields.join(", ")}).`);
    process.exitCode = 1;
    return;
  }

  const pool = createPostgresPool(config.data, config.data.NOTIFICATION_WORKER_CONCURRENCY);
  const transport = createInvalidationTransport(config.data);
  const repository = createNotificationRepository(pool);
  const worker = createNotificationWorker(config.data, { process: async job => {
    const outcome = await repository.process(job);
    if (outcome === "completed") {
      // PostgreSQL has committed before any best-effort signal is sent.
      void publishNotificationInvalidations(pool, transport, job)
        .catch(() => operationalLog("NOTIFICATION_INVALIDATION_UNAVAILABLE","warn",{component:"notification-worker",outcome:"failure"}));
    }
    return outcome;
  } },
    (code, eventId) => operationalLog(code, code.includes("COMPLETED") ? "info" : "warn", {
      component:"notification-worker",outcome:code.includes("COMPLETED") ? "success" : "terminal_or_failure",eventId,
    }));
  let closing: Promise<void> | undefined;

  function shutdown() {
    closing ??= (async () => {
      const deadline = setTimeout(() => {
        operationalLog("worker.shutdown.deadline","error",{component:"notification-worker",errorCode:"SHUTDOWN_DEADLINE"});
        process.exit(1);
      }, 10_000).unref();
      try {
        await worker.close();
      } finally {
        transport.close();
        try {
          await pool.end();
        } finally {
          clearTimeout(deadline);
        }
      }
      operationalLog("worker.stopped","info",{component:"notification-worker"});
    })();
    void closing.catch(() => {});
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  worker.once("ready", () => operationalLog("worker.started","info",{component:"notification-worker"}));
  try {
    await worker.run();
  } finally {
    shutdown();
    try {
      await closing;
    } finally {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      process.off("SIGBREAK", shutdown);
    }
  }
}

void main().catch(() => {
  console.error("NOTIFICATION_WORKER_FAILED");
  process.exitCode = 1;
});
