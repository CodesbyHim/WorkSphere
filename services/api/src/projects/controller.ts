import { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import { ProjectError } from "../projects/errors.js";
import { createProjectService } from "../projects/service.js";
import { directoryCursor, directoryListQuery, signedUuidCursor, teamName } from "../projects/team-contract.js";
import type { Invalidation } from "../realtime/transport.js";
export function createProjectController(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment, publish?: (event: Extract<Invalidation, {
    type: "access.changed" | "teams.changed";
}>) => void) {
    const service = createProjectService(prisma);
    const invalid = (res: Response) => res.status(400).json({ error: { code: "INVALID_BODY", message: "Request body is invalid.", requestId: res.getHeader("X-Request-Id") } });
    const run = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) => { void fn(req, res).then(data => { if (data !== undefined)
        res.status(status).json(data); }).catch(e => { if (e instanceof ProjectError)
        res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: res.getHeader("X-Request-Id") } });
    else
        next(e); }); };
    const user = (res: Response) => res.locals.auth.identity.id, reqId = (res: Response) => String(res.getHeader("X-Request-Id"));
    const uuid = z.string().uuid(), org = (req: Request) => { const x = uuid.safeParse(req.params.organizationId); if (!x.success)
        throw new ProjectError(404, "NOT_FOUND", "Resource not found."); return x.data.toLowerCase(); };
    const id = (req: Request, key: string) => { const x = uuid.safeParse(req.params[key]); if (!x.success)
        throw new ProjectError(404, "NOT_FOUND", "Resource not found."); return x.data.toLowerCase(); };
    const teamsChanged = (organizationId: string) => publish?.({ version: 1, type: "teams.changed", organizationId });
    const invalidQuery = () => new ProjectError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
    function directoryPage(req: Request, scope: Parameters<typeof directoryCursor>[1]) {
        const query = scope === "active-grants"
            ? directoryListQuery.extend({ active: z.literal("true") }).safeParse(req.query)
            : directoryListQuery.safeParse(req.query);
        if (!query.success)
            throw invalidQuery();
        const organizationId = org(req);
        const resourceId = scope === "directory" ? null : id(req, req.params.teamId ? "teamId" : "projectId");
        const cursor = directoryCursor(config.AUTH_JWT_SECRET, scope, organizationId, resourceId, query.data);
        const after = query.data.cursor ? cursor.decode(query.data.cursor) : undefined;
        if (query.data.cursor && !after)
            throw invalidQuery();
        const { limit, search } = query.data;
        return { after, limit, search, cursor };
    }
    function paginated<T>(rows: T[], { limit, cursor }: ReturnType<typeof directoryPage>, getId: (row: T) => string) {
        const boundary = rows.length > limit ? rows[limit - 1] : undefined;
        return { data: rows.slice(0, limit), nextCursor: boundary ? cursor.encode(getId(boundary)) : null };
    }
    const accessChanged = (organizationId: string) => publish?.({ version: 1, type: "access.changed", organizationId });
    const createTeam = run(async (req, res) => {
        const body = z.strictObject({ name: teamName }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        const team = await service.createTeam(user(res), organizationId, body.data.name, reqId(res));
        teamsChanged(organizationId);
        return { team };
    }, 201);
    const listTeams = run(async (req, res) => {
        const pagination = directoryPage(req, "directory");
        return paginated(await service.listTeams(user(res), org(req), pagination), pagination, row => row.id);
    });
    const getTeam = run(async (req, res) => ({ team: await service.getTeam(user(res), org(req), id(req, "teamId")) }));
    const updateTeam = run(async (req, res) => {
        const body = z.strictObject({ name: teamName, expectedName: z.string().min(1).max(120) }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        const { name, expectedName } = body.data;
        const team = await service.updateTeam(user(res), organizationId, id(req, "teamId"), name, expectedName, reqId(res));
        if (team.name !== expectedName)
            teamsChanged(organizationId);
        return { team };
    });
    const enrollMember = run(async (req, res) => {
        const body = z.strictObject({ membershipId: uuid }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        const membership = await service.enroll(user(res), organizationId, id(req, "teamId"), body.data.membershipId, reqId(res));
        teamsChanged(organizationId);
        return { membership };
    }, 201);
    const listRoster = run(async (req, res) => {
        const pagination = directoryPage(req, "roster");
        const rows = await service.roster(user(res), org(req), id(req, "teamId"), pagination);
        return paginated(rows, pagination, row => row.memberId);
    });
    const listEligibleMembers = run(async (req, res) => {
        const pagination = directoryPage(req, "eligible");
        const rows = await service.eligibleTeamMembers(user(res), org(req), id(req, "teamId"), pagination);
        return paginated(rows, pagination, row => row.id);
    });
    const unenrollMember = run(async (req, res) => {
        const body = z.strictObject({ expectedJoinedAt: z.iso.datetime({ precision: 3 }).optional() }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        const expectedJoinedAt = body.data.expectedJoinedAt;
        await service.unenroll(user(res), organizationId, id(req, "teamId"), id(req, "membershipId"), reqId(res), expectedJoinedAt ? new Date(expectedJoinedAt) : undefined);
        teamsChanged(organizationId);
        res.status(204).end();
        return undefined;
    });
    const createProject = run(async (req, res) => { const b = z.object({ projectKey: z.string().trim().min(1).max(40).regex(/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/), title: z.string().trim().min(1).max(200) }).strict().safeParse(req.body); if (!b.success)
        return invalid(res); return { project: await service.createProject(user(res), org(req), b.data.projectKey, b.data.title, reqId(res)) }; }, 201);
    const listProjects = run(async (req, res) => {
        const parsed = directoryListQuery.extend({ cursor: uuid.optional() }).safeParse(req.query);
        if (!parsed.success) throw invalidQuery();
        const { cursor, limit, search } = parsed.data;
        const rows = await service.listProjects(user(res), org(req), cursor, limit, search);
        return { data: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]?.id : null };
    });
    const dashboard = run(async (req, res) => {
        if (Object.keys(req.query).length) throw invalidQuery();
        return service.dashboard(user(res), org(req));
    });
    const assignedTasks = run(async (req, res) => {
        const parsed = directoryListQuery.extend({ status: z.enum(["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"]).optional() }).safeParse(req.query);
        if (!parsed.success) throw invalidQuery();
        const { search, status, limit, cursor: token } = parsed.data;
        const organizationId = org(req);
        const cursor = signedUuidCursor(config.AUTH_JWT_SECRET, ["assigned-tasks:v1", user(res), organizationId, search, status, limit]);
        const after = token ? cursor.decode(token) : undefined;
        if (token && !after) throw invalidQuery();
        const rows = await service.assignedTasks(user(res), organizationId, { search, status, limit, after });
        return paginated(rows, { search, limit, cursor, after }, row => row.id);
    });
    const listAdministration = run(async (req, res) => {
        const parsed = directoryListQuery.safeParse(req.query);
        if (!parsed.success)
            throw invalidQuery();
        const query = { ...parsed.data, search: parsed.data.search.toLowerCase() };
        const organizationId = org(req);
        const cursor = signedUuidCursor(config.AUTH_JWT_SECRET, ["project-administration:v1", user(res), organizationId, query.search, query.limit]);
        const after = query.cursor ? cursor.decode(query.cursor) : undefined;
        if (query.cursor && !after)
            throw invalidQuery();
        const rows = await service.administration(user(res), organizationId, { ...query, after });
        return paginated(rows, { ...query, after, cursor }, row => row.id);
    });
    const getProject = run(async (req, res) => ({ project: await service.getProject(user(res), org(req), id(req, "projectId")) }));
    const updateProject = run(async (req, res) => { const b = z.object({ title: z.string().trim().min(1).max(200).optional(), archive: z.literal(true).optional() }).strict().refine(v => Object.keys(v).length > 0).safeParse(req.body); if (!b.success)
        return invalid(res); return { project: await service.updateProject(user(res), org(req), id(req, "projectId"), { title: b.data.title, archived: b.data.archive }, reqId(res)) }; });
    const grantAccess = run(async (req, res) => {
        const body = z.strictObject({ membershipId: uuid }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        const grant = await service.grant(user(res), organizationId, id(req, "projectId"), body.data.membershipId.toLowerCase(), reqId(res));
        accessChanged(organizationId);
        return { grant };
    }, 201);
    const listGrants = run(async (req, res) => {
        const active = req.query.active === "true";
        const pagination = directoryPage(req, active ? "active-grants" : "grants");
        const rows = await service.grants(user(res), org(req), id(req, "projectId"), pagination, active);
        return paginated(rows, pagination, row => row.memberId);
    });
    const listCandidates = (scope: "grant-candidates" | "assignees") => run(async (req, res) => {
        const pagination = directoryPage(req, scope);
        const rows = await service.candidates(user(res), org(req), id(req, "projectId"), scope, pagination);
        return paginated(rows, pagination, row => row.memberId);
    });
    const revokeAccess = run(async (req, res) => {
        const body = z.strictObject({ expectedGrantedAt: z.iso.datetime({ precision: 3 }) }).safeParse(req.body);
        if (!body.success)
            return invalid(res);
        const organizationId = org(req);
        await service.revoke(user(res), organizationId, id(req, "projectId"), id(req, "membershipId"), reqId(res), new Date(body.data.expectedGrantedAt));
        accessChanged(organizationId);
        res.status(204).end();
    });
    return { dashboard, assignedTasks, createTeam, listTeams, getTeam, updateTeam, enrollMember, listRoster, listEligibleMembers, unenrollMember, createProject, listProjects, listAdministration, getProject, updateProject, grantAccess, listGrants, listCandidates, revokeAccess };
}
