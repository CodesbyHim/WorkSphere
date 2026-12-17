import { createPostgresPool } from "./dependencies/postgres.js";
import { analyticsDispatcherEnvironment } from "./outbox/config.js";
import { createAnalyticsQueue } from "./analytics/queue.js";
import { createAnalyticsDispatcher } from "./analytics/dispatcher.js";
import { operationalLog } from "./observability.js";

async function main(){
 const parsed=analyticsDispatcherEnvironment.safeParse(process.env);
 if(!parsed.success){console.error("Invalid analytics dispatcher environment.");process.exitCode=1;return;}
 const pool=createPostgresPool(parsed.data,2),queue=createAnalyticsQueue(parsed.data);
 const dispatcher=createAnalyticsDispatcher(pool,queue,parsed.data,(code,jobId)=>operationalLog(code,"warn",{component:"analytics-dispatcher",outcome:"failure",jobId}));
 const stop=new AbortController();
 let deadline:NodeJS.Timeout|undefined;
 const shutdown=()=>{if(stop.signal.aborted)return;stop.abort();deadline=setTimeout(()=>{console.error("ANALYTICS_SHUTDOWN_DEADLINE");process.exit(1);},10_000).unref();};
 process.on("SIGINT",shutdown);process.on("SIGTERM",shutdown);if(process.platform==="win32")process.on("SIGBREAK",shutdown);
 console.log("ANALYTICS_DISPATCHER_STARTED");
 try{await dispatcher.run(stop.signal);}finally{
  shutdown();
  const results=await Promise.allSettled([queue.close(),pool.end()]);
  if(deadline)clearTimeout(deadline);
  process.off("SIGINT",shutdown);process.off("SIGTERM",shutdown);process.off("SIGBREAK",shutdown);
  if(results.some(result=>result.status==="rejected")){console.error("ANALYTICS_DISPATCHER_CLEANUP_FAILED");process.exitCode=1;}
  else console.log("ANALYTICS_DISPATCHER_STOPPED");
 }
}
void main().catch(()=>{console.error("ANALYTICS_DISPATCHER_FAILED");process.exitCode=1;});
