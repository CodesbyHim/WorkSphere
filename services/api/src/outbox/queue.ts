import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { DispatcherEnvironment } from "./config.js";
import { outboxJobId, outboxJobName, outboxJobPayload, outboxQueueName,
  type OutboxJobPayload } from "./contract.js";

export type QueueStatus = "healthy" | "missing" | "failed" | "completed" | "invalid";

export interface OutboxQueue {
  inspect(payload: OutboxJobPayload): Promise<QueueStatus>;
  deliver(payload: OutboxJobPayload, state: "missing" | "failed" | "completed"): Promise<void>;
  close(): Promise<void>;
}

export function createOutboxQueue(config: DispatcherEnvironment): OutboxQueue {
  const redis = new Redis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    password: config.REDIS_PASSWORD,
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    autoResendUnfulfilledCommands: false,
    connectTimeout: 750,
    commandTimeout: 750,
    socketTimeout: 1_000,
  });
  // The dispatcher classifies command failures and never emits raw Redis errors.
  redis.on("error", () => {});
  let queue: Queue<OutboxJobPayload> | undefined;

  async function ready() {
    if (redis.status !== "ready") {
      const deadline = setTimeout(() => redis.disconnect(), 1_000);
      try {
        await redis.connect();
      } finally {
        clearTimeout(deadline);
      }
    }
    if (!queue) {
      const candidate = new Queue<OutboxJobPayload>(outboxQueueName, {
        connection: redis, skipMetasUpdate: true,
      });
      candidate.on("error", () => {});
      try {
        await candidate.waitUntilReady();
        queue = candidate;
      } catch (error) {
        await candidate.close();
        throw error;
      }
    }
    return queue;
  }

  return {
    async inspect(payload) {
      const queue = await ready();
      const id = outboxJobId(payload);
      const job = await queue.getJob(id);
      if (!job) return "missing";
      const parsed = outboxJobPayload.safeParse(job.data);
      if (!parsed.success || outboxJobId(parsed.data) !== id || job.name !== outboxJobName) return "invalid";
      switch (await job.getState()) {
        case "waiting":
        case "waiting-children":
        case "prioritized":
        case "delayed":
        case "active":
          return "healthy";
        case "failed":
          return "failed";
        case "completed":
          return "completed";
        default:
          // The job may have disappeared between reads. An orphaned hash or
          // a concurrent replacement requires another observation.
          if (!await queue.getJob(id)) return "missing";
          throw new Error("Queue job state could not be confirmed");
      }
    },
    async deliver(payload, state) {
      const data = outboxJobPayload.parse(payload);
      const id = outboxJobId(data);
      const queue = await ready();
      if (state === "missing") {
        await queue.add(outboxJobName, data, { jobId: id, attempts: 1 });
        return;
      }
      const job = await queue.getJob(id);
      if (!job) {
        await queue.add(outboxJobName, data, { jobId: id, attempts: 1 });
        return;
      }
      // BullMQ atomically moves a job only from the specified terminal set.
      await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
    },
    async close() {
      redis.disconnect();
      await queue?.close();
    },
  };
}
