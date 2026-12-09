import { createPostgresPool } from "./dependencies/postgres.js";
import { notificationWorkerEnvironment } from "./outbox/config.js";
import { createNotificationRepository } from "./outbox/notification-repository.js";
import { createNotificationWorker } from "./outbox/notification-worker.js";
import { createInvalidationTransport } from "./realtime/transport.js";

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
      void pool.query<{ recipient_id: string; project_id: string; task_id: string }>(`SELECT n.recipient_id, a.project_id, a.task_id
        FROM notifications n JOIN outbox_events e ON e.organization_id=n.organization_id AND e.id=n.source_event_id
        JOIN activity a ON a.organization_id=e.organization_id AND a.id=e.activity_id
        WHERE n.organization_id=$1 AND n.source_event_id=$2`, [job.organizationId, job.eventId])
        .then(result => { for (const row of result.rows) transport.publish({ version: 1,
          type: "notifications.changed", organizationId: job.organizationId, recipientId: row.recipient_id,
          projectId: row.project_id, taskId: row.task_id }); })
        .catch(() => console.warn("NOTIFICATION_INVALIDATION_UNAVAILABLE"));
    }
    return outcome;
  } },
    (code, eventId) => console.warn(code, eventId ?? ""));
  let closing: Promise<void> | undefined;

  function shutdown() {
    closing ??= (async () => {
      const deadline = setTimeout(() => {
        console.error("NOTIFICATION_SHUTDOWN_DEADLINE");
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
      console.log("NOTIFICATION_WORKER_STOPPED");
    })();
    void closing.catch(() => {});
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  worker.once("ready", () => console.log("NOTIFICATION_WORKER_STARTED"));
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
