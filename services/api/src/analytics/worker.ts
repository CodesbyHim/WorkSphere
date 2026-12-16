import { UnrecoverableError, Worker } from "bullmq";
import { z } from "zod";
import type { AnalyticsWorkerEnvironment } from "../outbox/config.js";
import { analyticsQueueName, parseAnalyticsJob } from "./contract.js";
import type { createAnalyticsRepository } from "./repository.js";

const count = z.number().int().nonnegative();
const nonNegative = z.number().finite().nonnegative();
const outputSchema = z.object({
  version: z.literal(1),
  organizationId: z.string().uuid(),
  projectId: z.string().uuid(),
  asOf: z.string().datetime({ offset: true }),
  computedAt: z.string().datetime({ offset: true }),
  health: z.object({
    completionPercentage: z.number().finite().min(0).max(100).nullable(),
    statusDistribution: z.object({
      TODO: count, IN_PROGRESS: count, IN_REVIEW: count, DONE: count, BLOCKED: count,
    }).strict(),
    overdueIncomplete: count,
    taskCount: count,
    observationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).strict(),
  workload: z.object({
    byAssignee: z.array(z.object({
      assigneeId: z.string().uuid(), open: count, overdue: count,
    }).strict()).max(5_000),
    unassigned: z.object({ open: count, overdue: count }).strict(),
  }).strict(),
  cycleTime: z.object({
    count,
    missingHistoryCount: count,
    meanSeconds: nonNegative.nullable(),
    medianSeconds: nonNegative.nullable(),
    unit: z.literal("seconds"),
  }).strict(),
  delivery: z.object({
    completedCount: count,
    onTimeCount: count,
    lateCount: count,
    withoutDueDateCount: count,
    onTimeRate: z.number().finite().min(0).max(1).nullable(),
    lateRate: z.number().finite().min(0).max(1).nullable(),
    observationPeriod: z.object({ asOf: z.string().datetime({ offset: true }) }).strict(),
  }).strict(),
}).strict();
const MAX_ANALYTICS_BYTES = 2_000_000;

async function boundedBody(response: Response, signal: AbortSignal) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ANALYTICS_BYTES) {
    await response.body?.cancel();
    throw new Error("ANALYTICS_RESPONSE_TOO_LARGE");
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      if (signal.aborted) throw new Error("ANALYTICS_HTTP_DEADLINE");
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_ANALYTICS_BYTES) {
        throw new Error("ANALYTICS_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

export function createAnalyticsProcessor(
  repository: ReturnType<typeof createAnalyticsRepository>,
  config: AnalyticsWorkerEnvironment,
  log: (code: string, jobId?: string, fields?: { durationMs?: number }) => void = () => {},
) {
  return async (job: { name: string; id?: string; data: unknown }) => {
    const startedAt = process.hrtime.bigint();
    const payload = parseAnalyticsJob(job);
    if (!payload) {
      log("ANALYTICS_QUEUE_JOB_INVALID");
      throw new UnrecoverableError("ANALYTICS_QUEUE_JOB_INVALID");
    }

    const claimed = await repository.claim(payload);
    if (!claimed) {
      const current = await repository.durableState(payload);
      if (current?.state === "completed" || current?.state === "failed") return;
      log("ANALYTICS_JOB_NOT_CLAIMABLE", payload.analyticsJobId);
      throw new Error("ANALYTICS_JOB_NOT_CLAIMABLE");
    }

    let snapshot: Awaited<ReturnType<typeof repository.snapshot>>;
    try {
      snapshot = await repository.snapshot(payload);
    } catch (error) {
      const inputLimit = error instanceof Error && error.message === "INPUT_LIMIT";
      await repository.fail(payload, claimed.leaseToken,
        inputLimit ? "INPUT_LIMIT" : "DATABASE_UNAVAILABLE", claimed.job.attempts, inputLimit);
      log(inputLimit ? "ANALYTICS_INPUT_LIMIT" : "ANALYTICS_SNAPSHOT_FAILED", payload.analyticsJobId);
      if (inputLimit) throw new UnrecoverableError("INPUT_LIMIT");
      throw new Error("ANALYTICS_SNAPSHOT_FAILED", { cause: error });
    }

    const requestBody = JSON.stringify({
      version: 1,
      organizationId: payload.organizationId,
      projectId: payload.projectId,
      asOf: snapshot.asOf.toISOString(),
      tasks: snapshot.tasks,
    });
    if (Buffer.byteLength(requestBody, "utf8") > MAX_ANALYTICS_BYTES) {
      await repository.fail(payload, claimed.leaseToken, "INPUT_LIMIT", claimed.job.attempts, true);
      log("ANALYTICS_INPUT_LIMIT", payload.analyticsJobId);
      throw new UnrecoverableError("INPUT_LIMIT");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.ANALYTICS_HTTP_TIMEOUT_MS);
    let response: Response | undefined;
    let raw: unknown;
    let parsed: ReturnType<typeof outputSchema.safeParse>;
    try {
      response = await fetch(`${config.ANALYTICS_BASE_URL}/api/v1/project-metrics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.ANALYTICS_INTERNAL_SECRET}`,
          "X-Request-Id": `analytics-${payload.analyticsJobId}`,
        },
        body: requestBody,
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        const retryable = response.status === 429 || response.status >= 500;
        const code = response.status === 401 || response.status === 403 ? "AUTH_FAILED"
          : response.status === 413 ? "INPUT_LIMIT"
          : response.status === 400 || response.status === 422 ? "INVALID_INPUT"
          : retryable ? "FASTAPI_RETRY" : "FASTAPI_ERROR";
        await repository.fail(payload, claimed.leaseToken, code, claimed.job.attempts, !retryable);
        log(`ANALYTICS_${code}`, payload.analyticsJobId);
        if (!retryable) throw new UnrecoverableError(code);
        throw new Error("ANALYTICS_FASTAPI_RETRY");
      }
      raw = await boundedBody(response, controller.signal);
      parsed = outputSchema.safeParse(raw);
      if (!parsed.success ||
        parsed.data.organizationId !== payload.organizationId ||
        parsed.data.projectId !== payload.projectId ||
        Date.parse(parsed.data.asOf) !== snapshot.asOf.getTime() ||
        Date.parse(parsed.data.delivery.observationPeriod.asOf) !== snapshot.asOf.getTime()) {
        await repository.fail(payload, claimed.leaseToken, "MALFORMED_RESULT", claimed.job.attempts, true);
        log("ANALYTICS_MALFORMED_RESULT", payload.analyticsJobId);
        throw new UnrecoverableError("MALFORMED_RESULT");
      }
    } catch (error) {
      if (error instanceof UnrecoverableError) throw error;
      const deadline = controller.signal.aborted ||
        (error instanceof Error && error.message === "ANALYTICS_HTTP_DEADLINE");
      if (deadline) {
        await response?.body?.cancel().catch(() => {});
        await repository.fail(payload, claimed.leaseToken, "FASTAPI_UNAVAILABLE", claimed.job.attempts);
        log("ANALYTICS_FASTAPI_UNAVAILABLE", payload.analyticsJobId);
        throw new Error("ANALYTICS_FASTAPI_UNAVAILABLE", { cause: error });
      }
      if (error instanceof Error && error.message === "ANALYTICS_RESPONSE_TOO_LARGE") {
        await repository.fail(payload, claimed.leaseToken, "INPUT_LIMIT", claimed.job.attempts, true);
        log("ANALYTICS_INPUT_LIMIT", payload.analyticsJobId);
        throw new UnrecoverableError("INPUT_LIMIT");
      }
      if (response?.ok) {
        await response.body?.cancel();
        await repository.fail(payload, claimed.leaseToken, "MALFORMED_RESULT", claimed.job.attempts, true);
        log("ANALYTICS_MALFORMED_RESULT", payload.analyticsJobId);
        throw new UnrecoverableError("MALFORMED_RESULT");
      }
      await repository.fail(payload, claimed.leaseToken, "FASTAPI_UNAVAILABLE", claimed.job.attempts);
      log("ANALYTICS_FASTAPI_UNAVAILABLE", payload.analyticsJobId);
      throw new Error("ANALYTICS_FASTAPI_UNAVAILABLE", { cause: error });
    } finally {
      clearTimeout(timer);
    }

    const completed = await repository.complete(payload, claimed.leaseToken, parsed!.data, snapshot.asOf);
    if (!completed) {
      log("ANALYTICS_STALE_LEASE", payload.analyticsJobId);
      throw new Error("ANALYTICS_STALE_LEASE");
    }
    log("ANALYTICS_JOB_COMPLETED", payload.analyticsJobId,
      { durationMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000 });
  };
}

export function createAnalyticsWorker(
  config: AnalyticsWorkerEnvironment,
  repository: ReturnType<typeof createAnalyticsRepository>,
  log: (code: string, jobId?: string, fields?: { durationMs?: number }) => void = () => {},
) {
  const worker = new Worker(analyticsQueueName, createAnalyticsProcessor(repository, config, log), {
    autorun: false,
    concurrency: config.ANALYTICS_WORKER_CONCURRENCY,
    lockDuration: 30_000,
    lockRenewTime: 15_000,
    stalledInterval: 30_000,
    maxStalledCount: 1,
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
    log("ANALYTICS_QUEUE_ERROR");
  });
  worker.on("stalled", () => log("ANALYTICS_JOB_STALLED"));
  return worker;
}
