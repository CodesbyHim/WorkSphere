import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { ProjectError } from "../projects/errors.js";
import { auditPage } from "../audit/contract.js";
import { createAuditService, invalidAuditQuery } from "../audit/service.js";

export function createAuditRoutes(db: PrismaClient, sessions: ReturnType<typeof createSessionService>, secret: string) {
  const router = Router();
  const service = createAuditService(db, secret);
  const uuid = z.uuid().transform(value => value.toLowerCase());
  const read: RequestHandler = async (req, res, next) => {
    try {
      const org = uuid.safeParse(req.params.organizationId);
      const project = req.params.projectId === undefined ? undefined : uuid.safeParse(req.params.projectId);
      if (!org.success || (project && !project.success)) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
      const query = auditPage.safeParse(req.query);
      if (!query.success) throw invalidAuditQuery();
      res.json(await service.list(res.locals.auth.identity.id, {
        organizationId: org.data, ...(project?.success ? { projectId: project.data } : {}),
      }, query.data));
    } catch (error) {
      if (!(error instanceof ProjectError)) return next(error);
      res.status(error.status).json({ error: { code: error.code, message: error.message, requestId: res.getHeader("X-Request-Id") } });
    }
  };
  const noStore: RequestHandler = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  router.get(["/organizations/:organizationId/audit-events", "/organizations/:organizationId/projects/:projectId/audit-events"],
    noStore, requireAuthentication(sessions), read);
  return router;
}
