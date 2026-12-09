import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createProjectService } from "../projects/service.js";
import { ProjectError } from "../projects/errors.js";

export function createProjectRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment,
  publish?: (event: { version: 1; type: "access.changed"; organizationId: string }) => void) {
  const router=Router(), service=createProjectService(prisma), auth=requireAuthentication(sessions);
  const invalid=(res:Response)=>res.status(400).json({error:{code:"INVALID_BODY",message:"Request body is invalid.",requestId:res.getHeader("X-Request-Id")}});
  const run=(fn:(req:Request,res:Response)=>Promise<unknown>,status=200)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).then(data=>{if(data!==undefined)res.status(status).json(data);}).catch(e=>{if(e instanceof ProjectError)res.status(e.status).json({error:{code:e.code,message:e.message,requestId:res.getHeader("X-Request-Id")}});else next(e);});};
  const user=(res:Response)=>res.locals.auth.identity.id, reqId=(res:Response)=>String(res.getHeader("X-Request-Id"));
  const uuid=z.string().uuid(), org=(req:Request)=>{const x=uuid.safeParse(req.params.organizationId);if(!x.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return x.data;};
  const id=(req:Request,key:string)=>{const x=uuid.safeParse(req.params[key]);if(!x.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return x.data;};
  const page=(req:Request)=>({cursor:typeof req.query.cursor==="string"&&uuid.safeParse(req.query.cursor).success?req.query.cursor:undefined,limit:Math.min(100,Math.max(1,Number.isInteger(Number(req.query.limit))?Number(req.query.limit):50))});
  router.use(auth,(req,res,next)=>{if(["GET","HEAD","OPTIONS"].includes(req.method)){next();return;}const s=res.locals.auth as {sessionId:string};const proof=createHmac("sha256",Buffer.from(config.AUTH_JWT_SECRET,"base64url")).update(`csrf:${s.sessionId}`).digest("base64url");const cookie=req.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("ws_csrf="))?.slice(8)??"",header=req.get("X-CSRF-Token")??"";const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};if(req.get("Origin")!==config.AUTH_TRUSTED_ORIGIN||!req.is("application/json")||!same(proof,cookie)||!same(proof,header)){res.status(403).json({error:{code:"REQUEST_REJECTED",message:"Request rejected.",requestId:res.getHeader("X-Request-Id")}});return;}next();});
  router.post("/organizations/:organizationId/teams",run(async(req,res)=>{const b=z.object({name:z.string().trim().min(1).max(120)}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{team:await service.createTeam(user(res),org(req),b.data.name,reqId(res))};},201));
  router.get("/organizations/:organizationId/teams",run(async(req,res)=>{const p=page(req),rows=await service.listTeams(user(res),org(req),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.id:null};}));
  router.get("/organizations/:organizationId/teams/:teamId",run(async(req,res)=>({team:await service.getTeam(user(res),org(req),id(req,"teamId"))})));
  router.patch("/organizations/:organizationId/teams/:teamId",run(async(req,res)=>{const b=z.object({name:z.string().trim().min(1).max(120)}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{team:await service.updateTeam(user(res),org(req),id(req,"teamId"),b.data.name,reqId(res))};}));
  router.post("/organizations/:organizationId/teams/:teamId/memberships",run(async(req,res)=>{const b=z.object({membershipId:uuid}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{membership:await service.enroll(user(res),org(req),id(req,"teamId"),b.data.membershipId,reqId(res))};},201));
  router.get("/organizations/:organizationId/teams/:teamId/memberships",run(async(req,res)=>{const p=page(req),rows=await service.roster(user(res),org(req),id(req,"teamId"),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.memberId:null};}));
  router.delete("/organizations/:organizationId/teams/:teamId/memberships/:membershipId",run(async(req,res)=>{await service.unenroll(user(res),org(req),id(req,"teamId"),id(req,"membershipId"),reqId(res));res.status(204).end();return undefined;}));
  router.post("/organizations/:organizationId/projects",run(async(req,res)=>{const b=z.object({projectKey:z.string().trim().min(1).max(40).regex(/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/),title:z.string().trim().min(1).max(200)}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{project:await service.createProject(user(res),org(req),b.data.projectKey,b.data.title,reqId(res))};},201));
  router.get("/organizations/:organizationId/projects",run(async(req,res)=>{const p=page(req),rows=await service.listProjects(user(res),org(req),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.id:null};}));
  router.get("/organizations/:organizationId/projects/:projectId",run(async(req,res)=>({project:await service.getProject(user(res),org(req),id(req,"projectId"))})));
  router.patch("/organizations/:organizationId/projects/:projectId",run(async(req,res)=>{const b=z.object({title:z.string().trim().min(1).max(200).optional(),archive:z.literal(true).optional()}).strict().refine(v=>Object.keys(v).length>0).safeParse(req.body);if(!b.success)return invalid(res);return{project:await service.updateProject(user(res),org(req),id(req,"projectId"),{title:b.data.title,archived:b.data.archive},reqId(res))};}));
  router.post("/organizations/:organizationId/projects/:projectId/grants",run(async(req,res)=>{const b=z.object({membershipId:uuid}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{grant:await service.grant(user(res),org(req),id(req,"projectId"),b.data.membershipId,reqId(res))};},201));
  router.get("/organizations/:organizationId/projects/:projectId/grants",run(async(req,res)=>{const p=page(req),rows=await service.grants(user(res),org(req),id(req,"projectId"),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.memberId:null};}));
  router.delete("/organizations/:organizationId/projects/:projectId/grants/:membershipId",run(async(req,res)=>{const organizationId=org(req);await service.revoke(user(res),organizationId,id(req,"projectId"),id(req,"membershipId"),reqId(res));publish?.({version:1,type:"access.changed",organizationId});res.status(204).end();return undefined;}));
  return router;
}
