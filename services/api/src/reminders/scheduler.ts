import { setTimeout as sleep } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";

export type ReminderSchedulerConfig = {
  REMINDER_POLL_MS: number; REMINDER_BATCH_SIZE: number;
  REMINDER_ORGANIZATION_BATCH_SIZE: number; REMINDER_CATCHUP_MS: number;
};

const selectOrganizations = `
  SELECT id FROM organizations WHERE archived_at IS NULL
    AND ($1::uuid IS NULL OR id > $1::uuid)
  ORDER BY id LIMIT $2`;

async function createForOrganization(client: PoolClient, organizationId: string, now: Date, cutoff: Date, limit: number) {
  const result = await client.query<{ created: number }>(`
    WITH candidates AS MATERIALIZED (
      SELECT task.organization_id,task.project_id,task.id task_id,task.assignee_id,task.due_on,
        reminder.kind,reminder.scheduled_at
      FROM tasks task JOIN projects project ON project.organization_id=task.organization_id AND project.id=task.project_id
      CROSS JOIN LATERAL (VALUES
        ('task.due_today'::text, ((task.due_on + time '09:00') AT TIME ZONE 'UTC')),
        ('task.overdue'::text, ((task.due_on + 1 + time '09:00') AT TIME ZONE 'UTC'))
      ) reminder(kind,scheduled_at)
      WHERE task.organization_id=$1 AND task.due_on IS NOT NULL AND task.assignee_id IS NOT NULL
        AND task.status <> 'DONE' AND task.completed_at IS NULL AND task.archived_at IS NULL
        AND project.archived_at IS NULL AND reminder.scheduled_at <= $2 AND reminder.scheduled_at > $3
        AND ((reminder.kind='task.due_today' AND task.due_on=($2::timestamptz AT TIME ZONE 'UTC')::date)
          OR (reminder.kind='task.overdue' AND task.due_on < ($2::timestamptz AT TIME ZONE 'UTC')::date))
        AND EXISTS (SELECT FROM organizations o WHERE o.id=task.organization_id AND o.archived_at IS NULL)
        AND EXISTS (SELECT FROM project_memberships g JOIN memberships m ON m.organization_id=g.organization_id AND m.id=g.member_id
          JOIN users u ON u.id=m.user_id WHERE g.organization_id=task.organization_id AND g.project_id=task.project_id
          AND g.member_id=task.assignee_id AND g.ended_at IS NULL AND m.removed_at IS NULL AND u.disabled_at IS NULL
          AND m.role IN ('owner','manager','member'))
        AND NOT EXISTS (SELECT FROM reminder_occurrences old WHERE old.organization_id=task.organization_id
          AND old.task_id=task.id AND old.kind=reminder.kind AND old.due_on=task.due_on)
      ORDER BY reminder.scheduled_at,task.id,reminder.kind LIMIT $4
    ), inserted AS (
      INSERT INTO reminder_occurrences(organization_id,project_id,task_id,assignee_id,kind,due_on,scheduled_at)
      SELECT organization_id,project_id,task_id,assignee_id,kind,due_on,scheduled_at FROM candidates
      ON CONFLICT (organization_id,task_id,kind,due_on) DO NOTHING RETURNING *
    ), events AS (
      INSERT INTO outbox_events(organization_id,reminder_occurrence_id,kind,payload)
      SELECT organization_id,id,kind,jsonb_build_object('occurrenceId',id,'projectId',project_id,'taskId',task_id)
      FROM inserted RETURNING id,organization_id,reminder_occurrence_id
    ), targets AS (
      INSERT INTO notification_targets(organization_id,source_event_id,recipient_id)
      SELECT e.organization_id,e.id,o.assignee_id FROM events e JOIN inserted o
        ON o.organization_id=e.organization_id AND o.id=e.reminder_occurrence_id
      RETURNING 1
    ) SELECT count(*)::int created FROM inserted
  `,[organizationId,now,cutoff,limit]);
  return result.rows[0]?.created ?? 0;
}

export function createReminderScheduler(pool: Pick<Pool,"connect">, config: ReminderSchedulerConfig,
  now?: () => Date, log: (code: string) => void = () => {}) {
  let lastOrganizationId: string | null = null;
  async function tick(signal?: AbortSignal) {
    if(signal?.aborted)return 0;
    const client=await pool.connect(); let count=0;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL transaction_timeout='8s'");
      const instant=now?.() ?? (await client.query<{instant:Date}>("SELECT clock_timestamp() AS instant")).rows[0].instant;
      const cutoff=new Date(instant.getTime()-config.REMINDER_CATCHUP_MS);
      const organizations=await client.query<{id:string}>(selectOrganizations,[lastOrganizationId,config.REMINDER_ORGANIZATION_BATCH_SIZE]);
      if(organizations.rows.length<config.REMINDER_ORGANIZATION_BATCH_SIZE && lastOrganizationId){
        const wrapped=await client.query<{id:string}>(`
          SELECT id FROM organizations WHERE archived_at IS NULL AND id <= $1::uuid
          ORDER BY id LIMIT $2`,[lastOrganizationId,config.REMINDER_ORGANIZATION_BATCH_SIZE-organizations.rows.length]);
        organizations.rows.push(...wrapped.rows);
      }
      let lastVisited=lastOrganizationId;
      for(const row of organizations.rows){
        if(signal?.aborted)break;
        lastVisited=row.id;
        const lock=await client.query("SELECT id FROM organizations WHERE id=$1 AND archived_at IS NULL FOR UPDATE SKIP LOCKED",[row.id]);
        if(!lock.rowCount)continue;
        count+=await createForOrganization(client,row.id,instant,cutoff,Math.min(50,config.REMINDER_BATCH_SIZE-count));
        if(count>=config.REMINDER_BATCH_SIZE)break;
      }
      await client.query("COMMIT"); lastOrganizationId=lastVisited; return count;
    }catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;}finally{client.release();}
  }
  return {tick,async run(signal:AbortSignal){while(!signal.aborted){try{await tick(signal);}catch{log("REMINDER_SCAN_FAILED");} await sleep(config.REMINDER_POLL_MS,undefined,{signal}).catch(error=>{if(!signal.aborted)throw error;});}}};
}
