import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import type { AnalyticsPayload } from "./contract.js";

export type AnalyticsQueueLike = {
  inspect(payload: AnalyticsPayload): Promise<"healthy" | "missing" | "failed" | "completed" | "invalid">;
  deliver(payload: AnalyticsPayload, state: "missing" | "failed" | "completed"): Promise<void>;
};

type DispatcherConfig = {
  ANALYTICS_DISPATCHER_BATCH_SIZE: number;
  ANALYTICS_DISPATCHER_LEASE_MS: number;
  ANALYTICS_DISPATCHER_POLL_MS: number;
  ANALYTICS_DISPATCHER_RECONCILE_MS: number;
};

export function createAnalyticsDispatcher(
  pool: Pool,
  queue: AnalyticsQueueLike,
  config: DispatcherConfig,
  log: (code: string, jobId?: string) => void = () => {},
) {
  let lastReconcile = 0;

  async function reconcileRows() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        UPDATE analytics_jobs SET state='failed',lease_token=NULL,lease_until=NULL,
          completed_at=clock_timestamp(),error_code='ATTEMPTS_EXHAUSTED'
        WHERE state='leased' AND lease_until<=clock_timestamp() AND attempts>=8
      `);
      await client.query(`
        UPDATE analytics_jobs SET state='pending',lease_token=NULL,lease_until=NULL,
          next_attempt_at=clock_timestamp()
        WHERE state='leased' AND lease_until<=clock_timestamp() AND attempts<8
      `);
      await client.query("COMMIT");
      lastReconcile = Date.now();
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function claimBatch() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string;
        organization_id: string;
        project_id: string;
        snapshot_date: string;
        metric_version: number;
        lease_token: string;
        recovery_count: number;
      }>(`
        WITH candidates AS MATERIALIZED (
          SELECT id FROM analytics_jobs
          WHERE state IN ('pending','dispatched') AND next_attempt_at<=clock_timestamp()
            AND attempts<8
          ORDER BY next_attempt_at,id
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE analytics_jobs j SET state='leased',lease_token=gen_random_uuid(),
          lease_until=clock_timestamp()+($2::int || ' milliseconds')::interval
        FROM candidates c WHERE j.id=c.id
        RETURNING j.id,j.organization_id,j.project_id,j.snapshot_date::text AS snapshot_date,j.metric_version,j.lease_token,j.recovery_count
      `, [config.ANALYTICS_DISPATCHER_BATCH_SIZE, config.ANALYTICS_DISPATCHER_LEASE_MS]);
      await client.query("COMMIT");
      return result.rows;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function settle(
    id: string,
    token: string,
    state: "dispatched" | "pending" | "failed",
    errorCode?: string,
  ) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const dueDelay = Math.min(
        config.ANALYTICS_DISPATCHER_RECONCILE_MS,
        Math.max(config.ANALYTICS_DISPATCHER_POLL_MS * 2, 1_000),
      );
      await client.query(`
        UPDATE analytics_jobs SET state=$3,lease_token=NULL,lease_until=NULL,
          next_attempt_at=CASE WHEN $3 IN ('pending','dispatched')
            THEN clock_timestamp()+($4::int || ' milliseconds')::interval ELSE next_attempt_at END,
          completed_at=CASE WHEN $3='failed' THEN clock_timestamp() ELSE NULL END,
          error_code=CASE WHEN $3='failed' THEN $5 ELSE NULL END
        WHERE id=$1 AND state='leased' AND lease_token=$2
      `, [id, token, state, dueDelay, errorCode ?? null]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function tick() {
    if (Date.now() - lastReconcile >= config.ANALYTICS_DISPATCHER_RECONCILE_MS) {
      await reconcileRows();
    }
    const rows = await claimBatch();
    let delivered = 0;
    for (const row of rows) {
      const payload: AnalyticsPayload = {
        version: 1,
        analyticsJobId: row.id,
        organizationId: row.organization_id,
        projectId: row.project_id,
        snapshotDate: row.snapshot_date,
        metricVersion: 1,
      };
      try {
        const status = await queue.inspect(payload);
        if (status === "invalid") {
          await settle(row.id, row.lease_token, "failed", "INVALID_QUEUE_JOB");
          continue;
        }
        if (status === "completed" && row.recovery_count > 0) {
          await settle(row.id, row.lease_token, "failed", "COMPLETED_QUEUE_JOB");
          continue;
        }
        await settle(row.id, row.lease_token, "dispatched");
        if (status === "healthy") continue;
        await queue.deliver(payload, status);
        delivered += 1;
      } catch {
        await settle(row.id, row.lease_token, "pending").catch(() => {});
        log("ANALYTICS_DISPATCH_FAILED", row.id);
      }
    }
    return delivered;
  }

  return {
    tick,
    reconcileRows,
    async run(signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          await tick();
        } catch {
          log("ANALYTICS_DISPATCH_FAILED");
        }
        await sleep(config.ANALYTICS_DISPATCHER_POLL_MS, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    },
  };
}
