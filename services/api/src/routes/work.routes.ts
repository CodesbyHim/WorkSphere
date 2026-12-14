import { Router,type Request,type Response,type NextFunction } from "express";
import { createHmac,timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient,TaskPriority,TaskStatus } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { ProjectError } from "../projects/errors.js";
import { createWorkService, type TaskFilters } from "../work/service.js";
import { signedUuidCursor } from "../projects/team-contract.js";
import { createWorkflowService } from "../workflows/service.js";
import { createCommentRoutes } from "./comments.routes.js";

export function createWorkRoutes(prisma:PrismaClient,sessions:ReturnType<typeof createSessionService>,config:ApiEnvironment,
  publish?: Parameters<typeof createWorkService>[1]){
  const router=Router(),service=createWorkService(prisma,publish),workflows=createWorkflowService(prisma),auth=requireAuthentication(sessions),uuid=z.string().uuid();
  const run=(fn:(req:Request,res:Response)=>Promise<unknown>,status=200)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).then(data=>{if(data!==undefined)res.status(status).json(data);}).catch(e=>{if(e instanceof ProjectError)res.status(e.status).json({error:{code:e.code,message:e.message,requestId:res.getHeader("X-Request-Id")}});else next(e);});};
  const invalid=(res:Response)=>res.status(400).json({error:{code:"INVALID_BODY",message:"Request body is invalid.",requestId:res.getHeader("X-Request-Id")}});
  const org=(req:Request)=>{const p=uuid.safeParse(req.params.organizationId);if(!p.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return p.data;};
  const id=(req:Request,key:string)=>{const p=uuid.safeParse(req.params[key]);if(!p.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return p.data;};
  const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>{const parsed=new Date(`${v}T00:00:00.000Z`);return !Number.isNaN(parsed.valueOf())&&parsed.toISOString().slice(0,10)===v;}).transform(v=>new Date(`${v}T00:00:00.000Z`));
  const nullableFilter = z.preprocess(v => v === "none" || v === "null" ? null : v,
    uuid.transform(value => value.toLowerCase()).nullable()).optional();
  const pageSchema=z.object({cursor:uuid.optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).passthrough();
  const page=(req:Request,res:Response)=>{const p=pageSchema.safeParse(req.query);if(!p.success){invalid(res);return null;}return p.data;};
  const workPage = { cursor: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) };
  const milestonePage = z.strictObject(workPage);
  const taskPage = z.strictObject({
    ...workPage,
    status: z.enum(["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"]).optional(),
    priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional(),
    assigneeId: nullableFilter, milestoneId: nullableFilter, parentId: nullableFilter,
    overdue: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  });
  const invalidPage = () => new ProjectError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
  function collectionPage(req: Request, resource: "tasks" | "milestones",
    { cursor, limit }: { cursor?: string; limit: number }, filters: TaskFilters = {}) {
    const organizationId = org(req), projectId = id(req, "projectId");
    // A missing filter is different from explicitly selecting an unassociated task.
    const signature = signedUuidCursor(config.AUTH_JWT_SECRET, [
      "project-work-page:v1", resource, organizationId.toLowerCase(), projectId.toLowerCase(), limit,
      { status: filters.status, priority: filters.priority, assigneeId: filters.assigneeId,
        milestoneId: filters.milestoneId, parentId: filters.parentId, overdue: filters.overdue },
    ]);
    const after = cursor === undefined ? undefined : signature.decode(cursor);
    if (cursor !== undefined && !after) throw invalidPage();
    return { organizationId, projectId, after, limit, signature };
  }
  function paginated<T extends { id: string }>(rows: T[], { limit, signature }: ReturnType<typeof collectionPage>) {
    return { data: rows.slice(0, limit), nextCursor: rows.length > limit ? signature.encode(rows[limit - 1].id) : null };
  }
  router.use(auth,(req,res,next)=>{if(["GET","HEAD","OPTIONS"].includes(req.method)){next();return;}const s=res.locals.auth as {sessionId:string};const proof=createHmac("sha256",Buffer.from(config.AUTH_JWT_SECRET,"base64url")).update(`csrf:${s.sessionId}`).digest("base64url");const cookie=req.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("ws_csrf="))?.slice(8)??"",header=req.get("X-CSRF-Token")??"";const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};if(req.get("Origin")!==config.AUTH_TRUSTED_ORIGIN||!req.is("application/json")||!same(proof,cookie)||!same(proof,header)){res.status(403).json({error:{code:"REQUEST_REJECTED",message:"Request rejected.",requestId:res.getHeader("X-Request-Id")}});return;}next();});
  router.use("/organizations/:organizationId/projects/:projectId/tasks/:taskId/comments",
    createCommentRoutes(prisma, config.AUTH_JWT_SECRET, publish));
  const status=z.enum(["TODO","IN_PROGRESS","IN_REVIEW","DONE","BLOCKED"]);
  const ruleBase="/organizations/:organizationId/projects/:projectId/workflow-rules";
  router.get(ruleBase,run(async(req,res)=>{const q=z.object({cursor:uuid.optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().safeParse(req.query);if(!q.success)return invalid(res);const rows=await workflows.list(res.locals.auth.identity.id,org(req),id(req,"projectId"),q.data.cursor,q.data.limit);return{data:rows.slice(0,q.data.limit),nextCursor:rows.length>q.data.limit?rows[q.data.limit-1]?.id:null};}));
  router.post(ruleBase,run(async(req,res)=>{const b=z.object({fromStatus:status,toStatus:status,recipientPolicy:z.literal("assignee"),enabled:z.boolean().optional()}).strict().refine(v=>v.fromStatus!==v.toStatus).safeParse(req.body);if(!b.success)return invalid(res);return{rule:await workflows.create(res.locals.auth.identity.id,org(req),id(req,"projectId"),b.data.fromStatus,b.data.toStatus,b.data.enabled??true,String(res.getHeader("X-Request-Id")))};},201));
  router.patch(`${ruleBase}/:ruleId`,run(async(req,res)=>{const b=z.object({fromStatus:status.optional(),toStatus:status.optional(),enabled:z.boolean().optional()}).strict().refine(v=>Object.keys(v).length>0).safeParse(req.body);if(!b.success)return invalid(res);return{rule:await workflows.update(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"ruleId"),b.data,String(res.getHeader("X-Request-Id")))};}));
  router.post("/organizations/:organizationId/projects/:projectId/milestones",run(async(req,res)=>{const b=z.object({title:z.string().trim().min(1).max(200),dueOn:date.nullable().optional()}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{milestone:await service.createMilestone(res.locals.auth.identity.id,org(req),id(req,"projectId"),b.data.title,b.data.dueOn??null,String(res.getHeader("X-Request-Id")))};},201));
  router.get("/organizations/:organizationId/projects/:projectId/milestones", run(async (req, res) => {
    const query = milestonePage.safeParse(req.query);
    if (!query.success) throw invalidPage();
    const p = collectionPage(req, "milestones", query.data);
    return paginated(await service.listMilestones(res.locals.auth.identity.id, p.organizationId, p.projectId, p.after, p.limit), p);
  }));
  router.get("/organizations/:organizationId/projects/:projectId/milestones/:milestoneId",run(async(req,res)=>({milestone:await service.getMilestone(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"milestoneId"))})));
  router.patch("/organizations/:organizationId/projects/:projectId/milestones/:milestoneId",run(async(req,res)=>{const b=z.object({title:z.string().trim().min(1).max(200).optional(),dueOn:date.nullable().optional()}).strict().refine(v=>Object.keys(v).length>0).safeParse(req.body);if(!b.success)return invalid(res);return{milestone:await service.updateMilestone(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"milestoneId"),b.data,String(res.getHeader("X-Request-Id")))};}));
  router.post("/organizations/:organizationId/projects/:projectId/tasks",run(async(req,res)=>{const b=z.object({title:z.string().trim().min(1).max(200),description:z.string().max(10000).default(""),status:z.enum(["TODO","IN_PROGRESS","IN_REVIEW","DONE","BLOCKED"]).default("TODO"),priority:z.enum(["LOW","MEDIUM","HIGH","URGENT"]).default("MEDIUM"),dueOn:date.nullable().optional(),milestoneId:uuid.nullable().optional(),assigneeId:uuid.nullable().optional(),parentId:uuid.nullable().optional()}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{task:await service.createTask(res.locals.auth.identity.id,org(req),id(req,"projectId"),{...b.data,dueOn:b.data.dueOn??null,milestoneId:b.data.milestoneId??null,assigneeId:b.data.assigneeId??null,parentId:b.data.parentId??null,status:b.data.status as TaskStatus,priority:b.data.priority as TaskPriority})};},201));
  router.get("/organizations/:organizationId/projects/:projectId/tasks", run(async (req, res) => {
    const query = taskPage.safeParse(req.query);
    if (!query.success) throw invalidPage();
    const { cursor, limit, ...filters } = query.data;
    const p = collectionPage(req, "tasks", { cursor, limit }, filters);
    return paginated(await service.listTasks(res.locals.auth.identity.id, p.organizationId, p.projectId, p.after, p.limit, filters), p);
  }));
  router.get("/organizations/:organizationId/projects/:projectId/tasks/:taskId",run(async(req,res)=>({task:await service.getTask(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"taskId"))})));
  router.get("/organizations/:organizationId/projects/:projectId/tasks/:taskId/activity",run(async(req,res)=>{const p=page(req,res);if(!p)return;const rows=await service.listActivity(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"taskId"),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.id:null};}));
  router.patch("/organizations/:organizationId/projects/:projectId/tasks/:taskId",run(async(req,res)=>{const b=z.object({expectedVersion:z.number().int().safe().positive(),title:z.string().trim().min(1).max(200).optional(),description:z.string().max(10000).optional(),status:z.enum(["TODO","IN_PROGRESS","IN_REVIEW","DONE","BLOCKED"]).optional(),priority:z.enum(["LOW","MEDIUM","HIGH","URGENT"]).optional(),dueOn:date.nullable().optional(),milestoneId:uuid.nullable().optional(),assigneeId:uuid.nullable().optional()}).strict().refine(v=>Object.keys(v).some(key=>key!=="expectedVersion")).safeParse(req.body);if(!b.success)return invalid(res);const {expectedVersion,...changes}=b.data;return{task:await service.updateTask(res.locals.auth.identity.id,org(req),id(req,"projectId"),id(req,"taskId"),expectedVersion,changes)};}));
  return router;
}
