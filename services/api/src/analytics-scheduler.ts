import { createPostgresPool } from "./dependencies/postgres.js";
import { analyticsSchedulerEnvironment } from "./outbox/config.js";
import { createAnalyticsScheduler } from "./analytics/scheduler.js";
import { operationalLog } from "./observability.js";

async function main() {
  const parsed = analyticsSchedulerEnvironment.safeParse(process.env);
  if (!parsed.success) { console.error("Invalid analytics scheduler environment."); process.exitCode=1; return; }
  const pool=createPostgresPool(parsed.data,2);
  const scheduler=createAnalyticsScheduler(pool,parsed.data,undefined,code=>operationalLog(code,"warn",{component:"analytics-scheduler",outcome:"failure"}));
  const controller=new AbortController();
  let closing: Promise<void>|undefined;
  const stop=()=>{controller.abort();closing??=pool.end();};
  process.on("SIGTERM",stop);process.on("SIGINT",stop);if(process.platform==="win32")process.on("SIGBREAK",stop);
  console.log("ANALYTICS_SCHEDULER_STARTED");
  try { await scheduler.run(controller.signal); }
  finally {
    stop();
    const deadline=setTimeout(()=>{console.error("ANALYTICS_SHUTDOWN_DEADLINE");process.exit(1);},10_000).unref();
    try { await closing; } finally { clearTimeout(deadline); process.off("SIGTERM",stop);process.off("SIGINT",stop);process.off("SIGBREAK",stop);console.log("ANALYTICS_SCHEDULER_STOPPED"); }
  }
}
void main().catch(()=>{console.error("ANALYTICS_SCHEDULER_FAILED");process.exitCode=1;});
