import { createPostgresPool } from "./dependencies/postgres.js";
import { analyticsWorkerEnvironment } from "./outbox/config.js";
import { createAnalyticsRepository } from "./analytics/repository.js";
import { createAnalyticsWorker } from "./analytics/worker.js";
import { operationalLog } from "./observability.js";

async function main(){
 const parsed=analyticsWorkerEnvironment.safeParse(process.env);
 if(!parsed.success){console.error("Invalid analytics worker environment.");process.exitCode=1;return;}
 const config=parsed.data,pool=createPostgresPool(config,config.ANALYTICS_WORKER_CONCURRENCY);
 const repository=createAnalyticsRepository(pool,config);
 const worker=createAnalyticsWorker(config,repository,(code,jobId,fields)=>operationalLog(code,code==="ANALYTICS_JOB_COMPLETED"?"info":"warn",{component:"analytics-worker",outcome:code==="ANALYTICS_JOB_COMPLETED"?"success":"failure",jobId,...fields}));
 let closing:Promise<void>|undefined;
 let deadline:NodeJS.Timeout|undefined;
 const shutdown=()=>{closing??=(async()=>{
  deadline=setTimeout(()=>{console.error("ANALYTICS_SHUTDOWN_DEADLINE");process.exit(1);},10_000).unref();
  const workerResult=await Promise.allSettled([worker.close()]);
  const poolResult=await Promise.allSettled([pool.end()]);
  if(deadline)clearTimeout(deadline);
  if(workerResult[0].status==="rejected"||poolResult[0].status==="rejected"){
   console.error("ANALYTICS_WORKER_CLEANUP_FAILED");process.exitCode=1;
  }else console.log("ANALYTICS_WORKER_STOPPED");
 })();void closing.catch(()=>{});};
 process.on("SIGINT",shutdown);process.on("SIGTERM",shutdown);if(process.platform==="win32")process.on("SIGBREAK",shutdown);
 worker.once("ready",()=>console.log("ANALYTICS_WORKER_STARTED"));
 try{await worker.run();}finally{
  shutdown();await closing;
  process.off("SIGINT",shutdown);process.off("SIGTERM",shutdown);process.off("SIGBREAK",shutdown);
 }
}
void main().catch(()=>{console.error("ANALYTICS_WORKER_FAILED");process.exitCode=1;});
