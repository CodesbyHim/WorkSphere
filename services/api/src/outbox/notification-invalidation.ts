import type { Pool } from "pg";
import type { OutboxJobPayload } from "./contract.js";
import type { Invalidation } from "../realtime/transport.js";

// Called only after the notification transaction commits. The source can be
// task activity, a reminder occurrence or a task comment.
export async function publishNotificationInvalidations(
  pool: Pick<Pool, "query">,
  transport: { publish(value: Invalidation): void },
  job: OutboxJobPayload,
) {
  const result = await pool.query<{ recipient_id: string; project_id: string; task_id: string }>(`
    SELECT n.recipient_id, coalesce(a.project_id, occurrence.project_id, comment.project_id) AS project_id,
      coalesce(a.task_id, occurrence.task_id, comment.task_id) AS task_id
    FROM notifications n JOIN outbox_events e ON e.organization_id=n.organization_id AND e.id=n.source_event_id
    LEFT JOIN activity a ON a.organization_id=e.organization_id AND a.id=e.activity_id
    LEFT JOIN reminder_occurrences occurrence ON occurrence.organization_id=e.organization_id
      AND occurrence.id=e.reminder_occurrence_id
    LEFT JOIN task_comments comment ON comment.organization_id=e.organization_id AND comment.id=e.comment_id
    WHERE n.organization_id=$1 AND n.source_event_id=$2
  `, [job.organizationId, job.eventId]);
  for (const row of result.rows) transport.publish({ version: 1,
    type: "notifications.changed", organizationId: job.organizationId,
    recipientId: row.recipient_id, projectId: row.project_id, taskId: row.task_id });
}
