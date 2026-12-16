import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createReminderScheduler } from "../src/reminders/scheduler.js";

const url=localDatabase(process.env.TEST_DATABASE_URL,["worksphere_test"]);
const pool=new Pool({connectionString:url.href,max:6});
const org="00000000-013b-4000-8000-000000000001";
const project="00000000-013b-4000-8000-000000000061";
const assignee="00000000-013b-4000-8000-000000000021";
const scanOrganizations:string[]=[];
const config={REMINDER_POLL_MS:300_000,REMINDER_BATCH_SIZE:500,REMINDER_ORGANIZATION_BATCH_SIZE:50,REMINDER_CATCHUP_MS:86_400_000};
async function task(due:string,status="TODO",owner:string|null=assignee,
  organizationId=org,projectId=project){
  const id=randomUUID();
  await pool.query(`INSERT INTO tasks(id,organization_id,project_id,title,due_on,status,assignee_id,completed_at)
    VALUES($1,$2,$3,'Scheduler fixture',$4,$5,$6,CASE WHEN $5::task_status='DONE' THEN now() ELSE NULL END)`, [id,organizationId,projectId,due,status,owner]);
  return id;
}
async function rows(id:string){return (await pool.query(`SELECT o.kind,e.id event_id,t.recipient_id
  FROM reminder_occurrences o JOIN outbox_events e ON e.reminder_occurrence_id=o.id
  JOIN notification_targets t ON t.source_event_id=e.id AND t.organization_id=e.organization_id
  WHERE o.task_id=$1 ORDER BY o.kind`,[id])).rows;}
beforeAll(async()=>{expect((await pool.query("SELECT current_database() name")).rows[0].name).toBe("worksphere_test");await seedFixtures(url.href);});
afterAll(async()=>{
  await pool.query("UPDATE organizations SET archived_at=now() WHERE id=ANY($1::uuid[])",[scanOrganizations]);
  await pool.end();
});

it("honors due-today, overdue and 24-hour boundaries with no duplicates",async()=>{
  const due=await task("2027-01-15");
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-01-15T08:59:59Z")).tick()).toBe(0);
  const atDue=createReminderScheduler(pool,config,()=>new Date("2027-01-15T09:00:00Z"));
  expect(await atDue.tick()).toBe(1);
  expect(await atDue.tick()).toBe(0);
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-01-16T08:59:59Z")).tick()).toBe(0);
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-01-16T09:00:00Z")).tick()).toBe(1);
  expect((await rows(due)).map(row=>row.kind)).toEqual(["task.due_today","task.overdue"]);
  const expired=await task("2027-01-12");
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-01-16T09:00:01Z")).tick()).toBe(0);
  expect(await rows(expired)).toHaveLength(0);
});

it("recovers a missed due-today occurrence after midnight within the open catch-up window",async()=>{
  const due=await task("2027-07-15");
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-07-16T08:59:59Z")).tick()).toBe(1);
  expect(await rows(due)).toHaveLength(1);
  expect((await rows(due))[0].kind).toBe("task.due_today");
});

it("uses the exact 24-hour lower-bound contract and excludes occurrences at the cutoff",async()=>{
  const due=await task("2027-08-16");
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-08-17T09:00:00Z")).tick()).toBe(1);
  expect((await rows(due)).map(row=>row.kind)).toEqual(["task.overdue"]);
  const within=await task("2027-08-17");
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-08-18T08:59:59.999Z")).tick()).toBe(1);
  expect((await rows(within)).map(row=>row.kind)).toEqual(["task.due_today"]);
});

it("excludes completed, unassigned and archived tasks and honors a changed due date",async()=>{
  const done=await task("2027-02-01","DONE");
  const unassigned=await task("2027-02-01","TODO",null);
  const archived=await task("2027-02-01");
  await pool.query("UPDATE tasks SET archived_at=now() WHERE id=$1",[archived]);
  const moved=await task("2027-02-01");
  await pool.query("UPDATE tasks SET due_on='2027-02-02' WHERE id=$1",[moved]);
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-02-01T09:00:00Z")).tick()).toBe(0);
  expect(await createReminderScheduler(pool,config,()=>new Date("2027-02-02T09:00:00Z")).tick()).toBe(1);
  for(const id of [done,unassigned,archived])expect(await rows(id)).toHaveLength(0);
  expect(await rows(moved)).toHaveLength(1);
});

it("serializes overlapping schedulers and rolls back the entire bundle on failure",async()=>{
  const id=await task("2027-03-01");
  const clock=()=>new Date("2027-03-01T09:00:00Z");
  const results=await Promise.all([createReminderScheduler(pool,config,clock).tick(),createReminderScheduler(pool,config,clock).tick()]);
  expect(results.reduce((a,b)=>a+b,0)).toBe(1);
  expect(await rows(id)).toHaveLength(1);
  const failed=await task("2027-04-01");
  const wrapped={connect:async()=>{
    const client=await pool.connect();
    return {query:async(sql:string,params?:unknown[])=>{
      if(sql==="COMMIT")throw new Error("synthetic commit failure");
      return client.query(sql,params);
    },release:()=>client.release()};
  }};
  await expect(createReminderScheduler(wrapped as never,config,()=>new Date("2027-04-01T09:00:00Z")).tick()).rejects.toThrow("synthetic commit failure");
  expect(await rows(failed)).toHaveLength(0);
});

it("advances across organizations with a one-organization scan cap",async()=>{
  const first=await task("2027-05-01");
  const second=await task("2027-05-01","TODO","00000000-013b-4000-8000-000000000022",
    "00000000-013b-4000-8000-000000000002","00000000-013b-4000-8000-000000000062");
  const fair=createReminderScheduler(pool,{...config,REMINDER_BATCH_SIZE:1,REMINDER_ORGANIZATION_BATCH_SIZE:1},
    ()=>new Date("2027-05-01T09:00:00Z"));
  expect(await fair.tick()).toBe(1);
  expect(await rows(first)).toHaveLength(1);
  expect(await rows(second)).toHaveLength(0);
  expect(await fair.tick()).toBe(1);
  expect(await rows(second)).toHaveLength(1);
  expect(await fair.tick()).toBe(0);
});

it("caps each organization at 50 occurrences and drains remaining work on the next tick",async()=>{
  await pool.query(`INSERT INTO tasks(organization_id,project_id,title,due_on,status,assignee_id)
    SELECT $1,$2,'Batch fixture','2027-06-01','TODO',$3 FROM generate_series(1,51)`, [org,project,assignee]);
  const other=await task("2027-06-01","TODO","00000000-013b-4000-8000-000000000022",
    "00000000-013b-4000-8000-000000000002","00000000-013b-4000-8000-000000000062");
  // Retained tenants from earlier integration files must not determine this test's scan coverage.
  const retained=await pool.query<{id:string}>(`INSERT INTO organizations(name,slug)
    SELECT 'Scheduler scan fixture', 'scheduler-scan-' || gen_random_uuid() FROM generate_series(1,120) RETURNING id`);
  scanOrganizations.push(...retained.rows.map(row=>row.id));
  // This case measures the per-tenant occurrence cap, independently of tenant pagination.
  // The one-organization scan test above covers cursor progress separately.
  const scopedPool={connect:async()=>{
    const client=await pool.connect();
    return {query:(sql:string,params?:unknown[])=>{
      if(sql.includes("SELECT id FROM organizations WHERE archived_at IS NULL")) {
        return client.query(sql.replace("WHERE archived_at IS NULL", "WHERE archived_at IS NULL AND id=ANY($3::uuid[])"),
          [...(params??[]),[org,"00000000-013b-4000-8000-000000000002"]]);
      }
      return client.query(sql,params);
    },release:()=>client.release()};
  }};
  const batch=createReminderScheduler(scopedPool as never,{...config,REMINDER_ORGANIZATION_BATCH_SIZE:2},
    ()=>new Date("2027-06-01T09:00:00Z"));
  expect(await batch.tick()).toBe(51);
  expect((await pool.query<{count:number}>(`SELECT count(*)::int count FROM reminder_occurrences o
    JOIN tasks t ON t.id=o.task_id WHERE t.title='Batch fixture'`)).rows[0].count).toBe(50);
  expect(await rows(other)).toHaveLength(1);
  expect(await batch.tick()).toBe(1);
  expect(await batch.tick()).toBe(0);
});

it("stops a running scheduler promptly after abort",async()=>{
  const controller=new AbortController();
  const running=createReminderScheduler(pool,{...config,REMINDER_POLL_MS:60_000},
    ()=>new Date("2028-01-01T00:00:00Z")).run(controller.signal);
  await new Promise(resolve=>setTimeout(resolve,50));
  controller.abort();
  await expect(Promise.race([running,new Promise((_,reject)=>setTimeout(()=>reject(new Error("shutdown deadline")),1_000))]))
    .resolves.toBeUndefined();
});
