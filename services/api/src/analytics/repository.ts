import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AnalyticsPayload } from "./contract.js";

export type AnalyticsRepositoryConfig = {
  ANALYTICS_HTTP_TIMEOUT_MS: number;
  ANALYTICS_INTERNAL_SECRET: string;
  ANALYTICS_BASE_URL: string;
  ANALYTICS_RETRY_BASE_MS: number;
  ANALYTICS_RETRY_MAX_MS: number;
};

export function createAnalyticsRepository(
  pool: Pool,
  config: Pick<AnalyticsRepositoryConfig, "ANALYTICS_RETRY_BASE_MS" | "ANALYTICS_RETRY_MAX_MS">,
  random: () => number = Math.random,
) {
  async function claim(payload: AnalyticsPayload) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL statement_timeout='5s'");
      await client.query("SET LOCAL transaction_timeout='8s'");
      const row = await client.query<{
        id:string; organization_id:string; project_id:string; snapshot_date:string;
        state:string; attempts:number; metric_version:number;
      }>(`
        SELECT id,organization_id,project_id,snapshot_date::text AS snapshot_date,state,attempts,metric_version
        FROM analytics_jobs
        WHERE id=$1 AND organization_id=$2 AND project_id=$3
          AND snapshot_date=$4::date AND metric_version=1
          AND state IN ('pending','dispatched')
          AND (state='dispatched' OR next_attempt_at <= clock_timestamp()) AND attempts < 8
        FOR UPDATE SKIP LOCKED
      `,[payload.analyticsJobId,payload.organizationId,payload.projectId,payload.snapshotDate]);
      if(!row.rowCount) { await client.query("ROLLBACK"); return null; }
      const job=row.rows[0];
      const leaseToken=randomUUID();
      const leaseMs=Math.min(300_000,60_000);
      const updated=await client.query<{id:string}>(`
        UPDATE analytics_jobs SET state='leased',attempts=attempts+1,
          lease_token=$2,lease_until=clock_timestamp()+($3::int || ' milliseconds')::interval
        WHERE id=$1 AND state IN ('pending','dispatched','leased')
        RETURNING id
      `,[job.id,leaseToken,leaseMs]);
      await client.query("COMMIT");
      return updated.rowCount ? { job: { ...job, attempts: job.attempts + 1 }, leaseToken } : null;
    } catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;} finally {client.release();}
  }

  async function snapshot(payload: AnalyticsPayload) {
    const client=await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query("SET LOCAL statement_timeout='5s'");
      await client.query("SET LOCAL transaction_timeout='8s'");
      const asOf= (await client.query<{as_of:Date}>("SELECT clock_timestamp() AS as_of")).rows[0].as_of;
      const tasks=await client.query<{
        status:string;due_on:string|null;completed_at:Date|null;assignee_id:string|null;task_id:string
      }>(`
        SELECT t.id task_id,t.status,t.due_on::text AS due_on,t.completed_at,t.assignee_id
        FROM tasks t JOIN projects p ON p.organization_id=t.organization_id AND p.id=t.project_id
        JOIN organizations o ON o.id=t.organization_id
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.archived_at IS NULL
          AND p.archived_at IS NULL AND o.archived_at IS NULL
        ORDER BY t.id LIMIT 5001
      `,[payload.organizationId,payload.projectId]);
      if(tasks.rows.length>5000)throw new Error("INPUT_LIMIT");
      const firstProgress=tasks.rows.length ? await client.query<{task_id:string;occurred_at:Date}>(`
        SELECT DISTINCT ON (a.task_id) a.task_id,a.occurred_at
        FROM activity a
        JOIN tasks t ON t.organization_id=a.organization_id AND t.project_id=a.project_id
          AND t.id=a.task_id AND t.archived_at IS NULL
        WHERE a.organization_id=$1 AND a.project_id=$2
          AND a.task_id=ANY($3::uuid[]) AND a.kind='task.updated'
          AND a.delta->'status'->>'new'='IN_PROGRESS'
        ORDER BY a.task_id,a.occurred_at,a.id
        LIMIT 5000
      `,[payload.organizationId,payload.projectId,tasks.rows.map(row=>row.task_id)]) : {rows:[]};
      const firstProgressByTask=new Map(firstProgress.rows.map(row=>[row.task_id,row.occurred_at]));
      await client.query("COMMIT");
      return {asOf,tasks:tasks.rows.map(row=>({
        status:row.status,
        dueOn:row.due_on,
        completedAt:row.completed_at?.toISOString()??null,
        firstInProgressAt:firstProgressByTask.get(row.task_id)?.toISOString()??null,
        assigneeId:row.assignee_id,
      }))};
    } catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;} finally {client.release();}
  }

  async function complete(payload:AnalyticsPayload,leaseToken:string,result:object,asOf:Date) {
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const updated=await client.query(`
        UPDATE analytics_jobs SET state='completed',lease_token=NULL,lease_until=NULL,
          completed_at=clock_timestamp(),as_of=$3::timestamptz,computed_at=clock_timestamp(),result=$4::jsonb
        WHERE id=$1 AND organization_id=$5 AND project_id=$6 AND state='leased' AND lease_token=$2
          AND lease_until>clock_timestamp()
        RETURNING id
      `,[payload.analyticsJobId,leaseToken,asOf,result,payload.organizationId,payload.projectId]);
      await client.query("COMMIT");
      return Boolean(updated.rowCount);
    } catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;} finally {client.release();}
  }

  async function fail(payload:AnalyticsPayload,leaseToken:string,code:string,attempts:number,failPermanently=false) {
    const state=failPermanently || attempts>=8?"failed":"pending";
    const exponential=Math.min(config.ANALYTICS_RETRY_MAX_MS,
      config.ANALYTICS_RETRY_BASE_MS * 2 ** Math.max(0,attempts-1));
    const delay=Math.floor(exponential*(0.8+random()*0.4));
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        UPDATE analytics_jobs SET state=$3,
          lease_token=NULL,lease_until=NULL,
          next_attempt_at=CASE WHEN $3='pending' THEN clock_timestamp()+($7::int || ' milliseconds')::interval ELSE next_attempt_at END,
          completed_at=CASE WHEN $3='failed' THEN clock_timestamp() ELSE NULL END,
          error_code=CASE WHEN $3='failed' THEN $4 ELSE NULL END
        WHERE id=$1 AND organization_id=$5 AND project_id=$6
          AND state='leased' AND lease_token=$2 AND lease_until>clock_timestamp()
      `,[payload.analyticsJobId,leaseToken,state,code,payload.organizationId,payload.projectId,delay]);
      await client.query("COMMIT");
    } catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;} finally {client.release();}
  }

  async function durableState(payload:AnalyticsPayload) {
    const result=await pool.query<{state:string;attempts:number}>(
      "SELECT state,attempts FROM analytics_jobs WHERE id=$1 AND organization_id=$2 AND project_id=$3",
      [payload.analyticsJobId,payload.organizationId,payload.projectId]);
    return result.rows[0]??null;
  }

  return {claim,snapshot,complete,fail,durableState};
}
