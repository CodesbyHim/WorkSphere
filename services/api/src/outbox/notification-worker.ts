import { UnrecoverableError, Worker } from "bullmq";
import type { NotificationWorkerEnvironment } from "./config.js";
import { outboxQueueName, parseOutboxJob } from "./contract.js";
import type { createNotificationRepository } from "./notification-repository.js";

type Repository = ReturnType<typeof createNotificationRepository>;
type Log = (code: string, eventId?: string) => void;

export function createNotificationProcessor(repository: Repository, log: Log) {
  return async (job: { name: string; id?: string; data: unknown }) => {
    const payload = parseOutboxJob(job);
    if (!payload) {
      log("QUEUE_JOB_INVALID");
      throw new UnrecoverableError("QUEUE_JOB_INVALID");
    }
    const outcome = await repository.process(payload).catch(() => {
      log("NOTIFICATION_PROCESSING_FAILED", payload.eventId);
      throw new Error("NOTIFICATION_PROCESSING_FAILED");
    });
    switch (outcome) {
      case "completed":
        log("NOTIFICATION_EVENT_COMPLETED", payload.eventId);
        return;
      case "already_completed":
        log("NOTIFICATION_EVENT_ALREADY_COMPLETED", payload.eventId);
        return;
      case "already_failed":
        log("NOTIFICATION_EVENT_ALREADY_FAILED", payload.eventId);
        return;
      case "missing":
        log("NOTIFICATION_EVENT_MISSING", payload.eventId);
        throw new UnrecoverableError("NOTIFICATION_EVENT_MISSING");
      default:
        log(outcome, payload.eventId);
        throw new UnrecoverableError(outcome);
    }
  };
}

export function createNotificationWorker(config: NotificationWorkerEnvironment, repository: Repository, log: Log) {
  const worker = new Worker(outboxQueueName, createNotificationProcessor(repository, log), {
    autorun: false,
    concurrency: config.NOTIFICATION_WORKER_CONCURRENCY,
    lockDuration: 30_000,
    lockRenewTime: 15_000,
    stalledInterval: 30_000,
    maxStalledCount: 1,
    maxStartedAttempts: 2,
    connection: {
      host: config.REDIS_HOST,
      port: config.REDIS_PORT,
      password: config.REDIS_PASSWORD,
      maxRetriesPerRequest: null,
      connectTimeout: 1_000,
      retryStrategy: (attempt: number) => Math.min(5_000, attempt * 1_000),
    },
  });
  let nextErrorLog = 0;
  worker.on("error", () => {
    const now = Date.now();
    if (now < nextErrorLog) return;
    nextErrorLog = now + 10_000;
    log("NOTIFICATION_QUEUE_ERROR");
  });
  worker.on("stalled", () => log("NOTIFICATION_JOB_STALLED"));
  return worker;
}
