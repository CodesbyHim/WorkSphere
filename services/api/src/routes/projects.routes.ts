import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createProjectService } from "../projects/service.js";
import { ProjectError } from "../projects/errors.js";
import { directoryCursor, directoryListQuery, signedUuidCursor, teamName } from "../projects/team-contract.js";
import type { Invalidation } from "../realtime/transport.js";

export function createProjectRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment,
  publish?: (event: Extract<Invalidation, { type: "access.changed" | "teams.changed" }>) => void) {
  const router=Router(), service=createProjectService(prisma), auth=requireAuthentication(sessions);
  const invalid=(res:Response)=>res.status(400).json({error:{code:"INVALID_BODY",message:"Request body is invalid.",requestId:res.getHeader("X-Request-Id")}});
  const run=(fn:(req:Request,res:Response)=>Promise<unknown>,status=200)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).then(data=>{if(data!==undefined)res.status(status).json(data);}).catch(e=>{if(e instanceof ProjectError)res.status(e.status).json({error:{code:e.code,message:e.message,requestId:res.getHeader("X-Request-Id")}});else next(e);});};
  const user=(res:Response)=>res.locals.auth.identity.id, reqId=(res:Response)=>String(res.getHeader("X-Request-Id"));
  const uuid=z.string().uuid(), org=(req:Request)=>{const x=uuid.safeParse(req.params.organizationId);if(!x.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return x.data.toLowerCase();};
  const id=(req:Request,key:string)=>{const x=uuid.safeParse(req.params[key]);if(!x.success)throw new ProjectError(404,"NOT_FOUND","Resource not found.");return x.data.toLowerCase();};
  const page=(req:Request)=>({cursor:typeof req.query.cursor==="string"&&uuid.safeParse(req.query.cursor).success?req.query.cursor:undefined,limit:Math.min(100,Math.max(1,Number.isInteger(Number(req.query.limit))?Number(req.query.limit):50))});
  router.use(auth,(req,res,next)=>{if(["GET","HEAD","OPTIONS"].includes(req.method)){next();return;}const s=res.locals.auth as {sessionId:string};const proof=createHmac("sha256",Buffer.from(config.AUTH_JWT_SECRET,"base64url")).update(`csrf:${s.sessionId}`).digest("base64url");const cookie=req.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("ws_csrf="))?.slice(8)??"",header=req.get("X-CSRF-Token")??"";const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};if(req.get("Origin")!==config.AUTH_TRUSTED_ORIGIN||!req.is("application/json")||!same(proof,cookie)||!same(proof,header)){res.status(403).json({error:{code:"REQUEST_REJECTED",message:"Request rejected.",requestId:res.getHeader("X-Request-Id")}});return;}next();});
  const teamsPath = "/organizations/:organizationId/teams";
  const teamPath = teamsPath + "/:teamId";
  const rosterPath = teamPath + "/memberships";
  const teamsChanged = (organizationId: string) => publish?.({ version: 1, type: "teams.changed", organizationId });
  const invalidQuery = () => new ProjectError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
  function directoryPage(req: Request, scope: Parameters<typeof directoryCursor>[1]) {
    const query = scope === "active-grants"
      ? directoryListQuery.extend({ active: z.literal("true") }).safeParse(req.query)
      : directoryListQuery.safeParse(req.query);
    if (!query.success) throw invalidQuery();
    const organizationId = org(req);
    const resourceId = scope === "directory" ? null : id(req, req.params.teamId ? "teamId" : "projectId");
    const cursor = directoryCursor(config.AUTH_JWT_SECRET, scope, organizationId, resourceId, query.data);
    const after = query.data.cursor ? cursor.decode(query.data.cursor) : undefined;
    if (query.data.cursor && !after) throw invalidQuery();
    const { limit, search } = query.data;
    return { after, limit, search, cursor };
  }
  function paginated<T>(rows: T[], { limit, cursor }: ReturnType<typeof directoryPage>, getId: (row: T) => string) {
    const boundary = rows.length > limit ? rows[limit - 1] : undefined;
    return { data: rows.slice(0, limit), nextCursor: boundary ? cursor.encode(getId(boundary)) : null };
  }

  router.post(teamsPath, run(async (req, res) => {
    const body = z.strictObject({ name: teamName }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    const team = await service.createTeam(user(res), organizationId, body.data.name, reqId(res));
    teamsChanged(organizationId);
    return { team };
  }, 201));
  router.get(teamsPath, run(async (req, res) => {
    const pagination = directoryPage(req, "directory");
    return paginated(await service.listTeams(user(res), org(req), pagination), pagination, row => row.id);
  }));
  router.get(teamPath, run(async (req, res) =>
    ({ team: await service.getTeam(user(res), org(req), id(req, "teamId")) })));
  router.patch(teamPath, run(async (req, res) => {
    const body = z.strictObject({ name: teamName, expectedName: z.string().min(1).max(120) }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    const { name, expectedName } = body.data;
    const team = await service.updateTeam(user(res), organizationId, id(req, "teamId"), name, expectedName, reqId(res));
    if (team.name !== expectedName) teamsChanged(organizationId);
    return { team };
  }));
  router.post(rosterPath, run(async (req, res) => {
    const body = z.strictObject({ membershipId: uuid }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    const membership = await service.enroll(user(res), organizationId, id(req, "teamId"), body.data.membershipId, reqId(res));
    teamsChanged(organizationId);
    return { membership };
  }, 201));
  router.get(rosterPath, run(async (req, res) => {
    const pagination = directoryPage(req, "roster");
    const rows = await service.roster(user(res), org(req), id(req, "teamId"), pagination);
    return paginated(rows, pagination, row => row.memberId);
  }));
  router.get(teamPath + "/eligible-members", run(async (req, res) => {
    const pagination = directoryPage(req, "eligible");
    const rows = await service.eligibleTeamMembers(user(res), org(req), id(req, "teamId"), pagination);
    return paginated(rows, pagination, row => row.id);
  }));
  router.delete(rosterPath + "/:membershipId", run(async (req, res) => {
    const body = z.strictObject({ expectedJoinedAt: z.iso.datetime({ precision: 3 }).optional() }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    const expectedJoinedAt = body.data.expectedJoinedAt;
    await service.unenroll(user(res), organizationId, id(req, "teamId"), id(req, "membershipId"), reqId(res),
      expectedJoinedAt ? new Date(expectedJoinedAt) : undefined);
    teamsChanged(organizationId);
    res.status(204).end();
    return undefined;
  }));
  router.post("/organizations/:organizationId/projects",run(async(req,res)=>{const b=z.object({projectKey:z.string().trim().min(1).max(40).regex(/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/),title:z.string().trim().min(1).max(200)}).strict().safeParse(req.body);if(!b.success)return invalid(res);return{project:await service.createProject(user(res),org(req),b.data.projectKey,b.data.title,reqId(res))};},201));
  router.get("/organizations/:organizationId/projects",run(async(req,res)=>{const p=page(req),rows=await service.listProjects(user(res),org(req),p.cursor,p.limit);return{data:rows.slice(0,p.limit),nextCursor:rows.length>p.limit?rows[p.limit-1]?.id:null};}));
  router.get("/organizations/:organizationId/projects/administration", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, run(async (req, res) => {
    const parsed = directoryListQuery.safeParse(req.query);
    if (!parsed.success) throw invalidQuery();
    const query = { ...parsed.data, search: parsed.data.search.toLowerCase() };
    const organizationId = org(req);
    const cursor = signedUuidCursor(config.AUTH_JWT_SECRET,
      ["project-administration:v1", user(res), organizationId, query.search, query.limit]);
    const after = query.cursor ? cursor.decode(query.cursor) : undefined;
    if (query.cursor && !after) throw invalidQuery();
    const rows = await service.administration(user(res), organizationId, { ...query, after });
    return paginated(rows, { ...query, after, cursor }, row => row.id);
  }));
  router.get("/organizations/:organizationId/projects/:projectId",run(async(req,res)=>({project:await service.getProject(user(res),org(req),id(req,"projectId"))})));
  router.patch("/organizations/:organizationId/projects/:projectId",run(async(req,res)=>{const b=z.object({title:z.string().trim().min(1).max(200).optional(),archive:z.literal(true).optional()}).strict().refine(v=>Object.keys(v).length>0).safeParse(req.body);if(!b.success)return invalid(res);return{project:await service.updateProject(user(res),org(req),id(req,"projectId"),{title:b.data.title,archived:b.data.archive},reqId(res))};}));
  const projectPath = "/organizations/:organizationId/projects/:projectId";
  const grantsPath = projectPath + "/grants";
  const accessChanged = (organizationId: string) => publish?.({ version: 1, type: "access.changed", organizationId });
  router.post(grantsPath, run(async (req, res) => {
    const body = z.strictObject({ membershipId: uuid }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    const grant = await service.grant(user(res), organizationId, id(req, "projectId"), body.data.membershipId.toLowerCase(), reqId(res));
    accessChanged(organizationId);
    return { grant };
  }, 201));
  router.get(grantsPath, run(async (req, res) => {
    const active = req.query.active === "true";
    const pagination = directoryPage(req, active ? "active-grants" : "grants");
    const rows = await service.grants(user(res), org(req), id(req, "projectId"), pagination, active);
    return paginated(rows, pagination, row => row.memberId);
  }));
  for (const scope of ["grant-candidates", "assignees"] as const) {
    router.get(projectPath + "/" + scope, run(async (req, res) => {
      const pagination = directoryPage(req, scope);
      const rows = await service.candidates(user(res), org(req), id(req, "projectId"), scope, pagination);
      return paginated(rows, pagination, row => row.memberId);
    }));
  }
  router.delete(grantsPath + "/:membershipId", run(async (req, res) => {
    const body = z.strictObject({ expectedGrantedAt: z.iso.datetime({ precision: 3 }) }).safeParse(req.body);
    if (!body.success) return invalid(res);
    const organizationId = org(req);
    await service.revoke(user(res), organizationId, id(req, "projectId"), id(req, "membershipId"), reqId(res),
      new Date(body.data.expectedGrantedAt));
    accessChanged(organizationId);
    res.status(204).end();
  }));
  return router;
}
