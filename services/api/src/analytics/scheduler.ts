import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";

export type AnalyticsSchedulerConfig = {
  ANALYTICS_SCHEDULER_POLL_MS: number;
  ANALYTICS_SCHEDULER_BATCH_SIZE: number;
  ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE: number;
};

export function createAnalyticsScheduler(pool: Pick<Pool, "connect">, config: AnalyticsSchedulerConfig,
  now?: () => Date, log: (code: string) => void = () => {}) {
  let lastOrganizationId: string | null = null;

  async function tick(signal?: AbortSignal) {
    if (signal?.aborted) return 0;
    const client = await pool.connect();
    let count = 0;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL transaction_timeout='8s'");
      const instant = now?.() ?? (await client.query<{ instant: Date }>(
        "SELECT clock_timestamp() AS instant",
      )).rows[0].instant;
      const snapshot = new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate()));
      const orgs = await client.query<{ id: string }>(`
        SELECT id FROM organizations
        WHERE archived_at IS NULL AND ($1::uuid IS NULL OR id > $1::uuid)
        ORDER BY id LIMIT $2`,
      [lastOrganizationId, config.ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE]);
      if (lastOrganizationId && orgs.rows.length < config.ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE) {
        const wrapped = await client.query<{ id: string }>(`
          SELECT id FROM organizations
          WHERE archived_at IS NULL AND id <= $1::uuid
          ORDER BY id LIMIT $2`,
        [lastOrganizationId, config.ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE - orgs.rows.length]);
        orgs.rows.push(...wrapped.rows);
      }
      let lastVisited = lastOrganizationId;
      for (const row of orgs.rows) {
        if (signal?.aborted) break;
        lastVisited = row.id;
        const lock = await client.query("SELECT id FROM organizations WHERE id=$1 AND archived_at IS NULL FOR UPDATE SKIP LOCKED", [row.id]);
        if (!lock.rowCount) continue;
        const result = await client.query<{ created: number }>(`
          WITH candidates AS MATERIALIZED (
            SELECT p.organization_id,p.id project_id
            FROM projects p
            WHERE p.organization_id=$1 AND p.archived_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM analytics_jobs j
                WHERE j.organization_id=p.organization_id AND j.project_id=p.id
                  AND j.snapshot_date=$2::date AND j.metric_version=1
              )
            ORDER BY p.id LIMIT $3
          ), inserted AS (
            INSERT INTO analytics_jobs(
              organization_id,project_id,snapshot_date,metric_version,request_source,
              state,next_attempt_at
            )
            SELECT organization_id,project_id,$2::date,1,'scheduled','pending',$4::timestamptz
            FROM candidates
            ON CONFLICT (organization_id,project_id,snapshot_date,metric_version) DO NOTHING
            RETURNING 1
          )
          SELECT count(*)::int AS created FROM inserted
        `, [row.id, snapshot, Math.max(1, config.ANALYTICS_SCHEDULER_BATCH_SIZE - count), instant]);
        count += result.rows[0]?.created ?? 0;
        if (count >= config.ANALYTICS_SCHEDULER_BATCH_SIZE) break;
      }
      await client.query("COMMIT");
      lastOrganizationId = lastVisited;
      return count;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    tick,
    async run(signal: AbortSignal) {
      while (!signal.aborted) {
        try { await tick(signal); } catch { log("ANALYTICS_SCAN_FAILED"); }
        await sleep(config.ANALYTICS_SCHEDULER_POLL_MS, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    },
  };
}
