import { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createWorkController } from "../work/controller.js";
import { createWorkService } from "../work/service.js";
import { createCommentRoutes } from "./comments.routes.js";
export function createWorkRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment, publish?: Parameters<typeof createWorkService>[1]) {
    const router = Router(), auth = requireAuthentication(sessions);
    const controllers = createWorkController(prisma, sessions, config, publish);
    router.use(auth, (req, res, next) => { if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        next();
        return;
    } const s = res.locals.auth as {
        sessionId: string;
    }; const proof = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${s.sessionId}`).digest("base64url"); const cookie = req.get("cookie")?.split(";").map(x => x.trim()).find(x => x.startsWith("ws_csrf="))?.slice(8) ?? "", header = req.get("X-CSRF-Token") ?? ""; const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }; if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") || !same(proof, cookie) || !same(proof, header)) {
        res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.", requestId: res.getHeader("X-Request-Id") } });
        return;
    } next(); });
    router.use("/organizations/:organizationId/projects/:projectId/tasks/:taskId/comments", createCommentRoutes(prisma, config.AUTH_JWT_SECRET, publish));
    const ruleBase = "/organizations/:organizationId/projects/:projectId/workflow-rules";
    router.get(ruleBase, controllers.listWorkflowRules);
    router.post(ruleBase, controllers.createWorkflowRule);
    router.patch(`${ruleBase}/:ruleId`, controllers.updateWorkflowRule);
    router.post("/organizations/:organizationId/projects/:projectId/milestones", controllers.createMilestone);
    router.get("/organizations/:organizationId/projects/:projectId/milestones", controllers.listMilestones);
    router.get("/organizations/:organizationId/projects/:projectId/milestones/:milestoneId", controllers.getMilestone);
    router.patch("/organizations/:organizationId/projects/:projectId/milestones/:milestoneId", controllers.updateMilestone);
    router.post("/organizations/:organizationId/projects/:projectId/tasks", controllers.createTask);
    router.get("/organizations/:organizationId/projects/:projectId/tasks", controllers.listTasks);
    router.get("/organizations/:organizationId/projects/:projectId/tasks/:taskId", controllers.getTask);
    router.get("/organizations/:organizationId/projects/:projectId/tasks/:taskId/activity", controllers.listActivity);
    router.patch("/organizations/:organizationId/projects/:projectId/tasks/:taskId", controllers.updateTask);
    return router;
}
