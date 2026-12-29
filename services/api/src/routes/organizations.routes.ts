import { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createOrganizationController } from "../organizations/controller.js";
import type { AuthDependencies, PublishAccessChange } from "./auth.routes.js";
export function createOrganizationRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment, { redis, ensureRedisReady, integrations }: Pick<AuthDependencies, "redis" | "ensureRedisReady" | "integrations">, publish?: PublishAccessChange) {
    const router = Router(), auth = requireAuthentication(sessions);
    const controllers = createOrganizationController(prisma, sessions, config, { redis, ensureRedisReady, integrations }, publish);
    router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
    router.use(auth);
    router.use((req, res, next) => {
        if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
            next();
            return;
        }
        const authSession = res.locals.auth as {
            sessionId: string;
        } | undefined;
        const proof = authSession ? createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${authSession.sessionId}`).digest("base64url") : "";
        const cookieValue = req.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("ws_csrf="))?.slice(8) ?? "";
        const headerValue = req.get("X-CSRF-Token") ?? "";
        const same = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
        if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") || !same(proof, headerValue) || !same(proof, cookieValue)) {
            res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.", requestId: res.getHeader("X-Request-Id") } });
            return;
        }
        next();
    });
    router.get("/", controllers.listOrganizations);
    router.post("/", controllers.createOrganization);
    router.get("/:organizationId", controllers.getOrganization);
    router.get("/:organizationId/onboarding", controllers.onboarding);
    router.patch("/:organizationId", controllers.updateOrganization);
    router.get("/:organizationId/memberships", controllers.listMemberships);
    router.patch("/:organizationId/memberships/:membershipId", controllers.updateMembership);
    router.delete("/:organizationId/memberships/:membershipId", controllers.removeMembership);
    router.post("/:organizationId/ownership-transfer", controllers.transferOwnership);
    router.get("/:organizationId/invitations", controllers.listInvitations);
    router.post("/:organizationId/invitations", controllers.createInvitation);
    router.delete("/:organizationId/invitations/:invitationId", controllers.revokeInvitation);
    router.post("/invitations/accept", controllers.acceptInvitation);
    return router;
}
