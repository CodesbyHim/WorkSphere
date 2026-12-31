import { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createProjectController } from "../projects/controller.js";
import type { Invalidation } from "../realtime/transport.js";
export function createProjectRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment, publish?: (event: Extract<Invalidation, {
    type: "access.changed" | "teams.changed";
}>) => void) {
    const router = Router(), auth = requireAuthentication(sessions);
    const controllers = createProjectController(prisma, sessions, config, publish);
    router.use(auth, (req, res, next) => { if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        next();
        return;
    } const s = res.locals.auth as {
        sessionId: string;
    }; const proof = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${s.sessionId}`).digest("base64url"); const cookie = req.get("cookie")?.split(";").map(x => x.trim()).find(x => x.startsWith("ws_csrf="))?.slice(8) ?? "", header = req.get("X-CSRF-Token") ?? ""; const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }; if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") || !same(proof, cookie) || !same(proof, header)) {
        res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.", requestId: res.getHeader("X-Request-Id") } });
        return;
    } next(); });
    const teamsPath = "/organizations/:organizationId/teams";
    const teamPath = teamsPath + "/:teamId";
    const rosterPath = teamPath + "/memberships";
    router.post(teamsPath, controllers.createTeam);
    router.get(teamsPath, controllers.listTeams);
    router.get(teamPath, controllers.getTeam);
    router.patch(teamPath, controllers.updateTeam);
    router.post(rosterPath, controllers.enrollMember);
    router.get(rosterPath, controllers.listRoster);
    router.get(teamPath + "/eligible-members", controllers.listEligibleMembers);
    router.delete(rosterPath + "/:membershipId", controllers.unenrollMember);
    router.get("/organizations/:organizationId/dashboard", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); }, controllers.dashboard);
    router.get("/organizations/:organizationId/assigned-tasks", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); }, controllers.assignedTasks);
    router.post("/organizations/:organizationId/projects", controllers.createProject);
    router.get("/organizations/:organizationId/projects", controllers.listProjects);
    router.get("/organizations/:organizationId/projects/administration", (req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    }, controllers.listAdministration);
    router.get("/organizations/:organizationId/projects/:projectId", controllers.getProject);
    router.patch("/organizations/:organizationId/projects/:projectId", controllers.updateProject);
    const projectPath = "/organizations/:organizationId/projects/:projectId";
    const grantsPath = projectPath + "/grants";
    router.post(grantsPath, controllers.grantAccess);
    router.get(grantsPath, controllers.listGrants);
    for (const scope of ["grant-candidates", "assignees"] as const) {
        router.get(projectPath + "/" + scope, controllers.listCandidates(scope));
    }
    router.delete(grantsPath + "/:membershipId", controllers.revokeAccess);
    return router;
}
