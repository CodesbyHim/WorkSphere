import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { AnalyticsDispatcherEnvironment } from "../outbox/config.js";
import { analyticsJobId, analyticsJobName, analyticsPayload, analyticsQueueName,
  parseAnalyticsJob, type AnalyticsPayload } from "./contract.js";

export type AnalyticsQueueStatus = "healthy"|"missing"|"failed"|"completed"|"invalid";

export function createAnalyticsQueue(config: AnalyticsDispatcherEnvironment) {
  const redis = new Redis({
    host: config.REDIS_HOST, port: config.REDIS_PORT, password: config.REDIS_PASSWORD,
    lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
    retryStrategy: () => null, connectTimeout: 750, commandTimeout: 750,
  });
  redis.on("error",()=>{});
  let queue: Queue<AnalyticsPayload>|undefined;
  async function ready() {
    if (redis.status !== "ready") await redis.connect();
    if (!queue) {
      queue = new Queue<AnalyticsPayload>(analyticsQueueName,{connection:redis,skipMetasUpdate:true});
      queue.on("error",()=>{});
      await queue.waitUntilReady();
    }
    return queue;
  }
  return {
    async inspect(payload: AnalyticsPayload): Promise<AnalyticsQueueStatus> {
      const q=await ready(), id=analyticsJobId(payload), job=await q.getJob(id);
      if(!job)return "missing";
      const parsed=parseAnalyticsJob(job);
      if(!parsed||analyticsJobId(parsed)!==id)return "invalid";
      switch(await job.getState()){case "waiting":case"waiting-children":case"prioritized":case"delayed":case"active":return "healthy";case"failed":return "failed";case"completed":return "completed";default: return await q.getJob(id)?"invalid":"missing";}
    },
    async deliver(payload: AnalyticsPayload,state:"missing"|"failed"|"completed") {
      const data=analyticsPayload.parse(payload),q=await ready(),id=analyticsJobId(data);
      if(state==="missing"){await q.add(analyticsJobName,data,{jobId:id,attempts:1,removeOnComplete:false,removeOnFail:false});return;}
      const job=await q.getJob(id);
      if(!job){await q.add(analyticsJobName,data,{jobId:id,attempts:1,removeOnComplete:false,removeOnFail:false});return;}
      await job.retry(state,{resetAttemptsMade:true,resetAttemptsStarted:true});
    },
    async close(){redis.disconnect();await queue?.close();}
  };
}
