import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { ProjectError } from "../projects/errors.js";
import { createAnalyticsService } from "../analytics/service.js";
import type { Redis } from "ioredis";

export function createAnalyticsRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>,
  config: ApiEnvironment, redis: Redis, ensureRedisReady: () => Promise<void>) {
  const router = Router();
  const service = createAnalyticsService(prisma);
  const uuid = z.string().uuid();
  const id = (req: Request, name: string) => {
    const parsed = uuid.safeParse(req.params[name]);
    if (!parsed.success) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    return parsed.data;
  };
  const run = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void fn(req, res).then(value => { if (value !== undefined) res.json(value); }).catch(error => {
        if (error instanceof ProjectError) res.status(error.status).json({ error: {
          code: error.code, message: error.message, requestId: res.getHeader("X-Request-Id") } });
        else next(error);
      });
    };
  router.use(requireAuthentication(sessions));
  router.get("/organizations/:organizationId/projects/:projectId/analytics", run(async (req, res) => {
    const userId = (res.locals.auth as { identity: { id: string } }).identity.id;
    return service.latest(userId, id(req, "organizationId"), id(req, "projectId"));
  }));
  router.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    const sessionId = (res.locals.auth as { sessionId: string }).sessionId;
    const proof = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
    const cookie = req.get("cookie")?.split(";").map(value => value.trim()).find(value => value.startsWith("ws_csrf="))?.slice(8) ?? "";
    const header = req.get("X-CSRF-Token") ?? "";
    const same = (a: string, b: string) => { const x=Buffer.from(a), y=Buffer.from(b); return x.length===y.length&&timingSafeEqual(x,y); };
    if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") || !same(proof,cookie) || !same(proof,header)) {
      res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.", requestId: res.getHeader("X-Request-Id") } });
      return;
    }
    next();
  });
  router.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    void (async () => {
      try {
        await ensureRedisReady();
        const userId = (res.locals.auth as { identity: { id: string } }).identity.id;
        const script = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n";
        const attempts = Number(await redis.eval(script, 1, `auth:analytics:${userId}`));
        if (attempts > 120) { res.set("Retry-After", "60").status(429).json({ error: { code:"RATE_LIMITED", message:"Too many attempts.", requestId:res.getHeader("X-Request-Id") } }); return; }
        next();
      } catch { res.status(503).json({ error: { code:"AUTH_UNAVAILABLE", message:"Authentication temporarily unavailable.", requestId:res.getHeader("X-Request-Id") } }); }
    })();
  });
  router.post("/organizations/:organizationId/projects/:projectId/analytics/refresh", run(async (req, res) => {
    if (!z.object({}).strict().safeParse(req.body).success) {
      res.status(400).json({ error: { code:"INVALID_BODY", message:"Request body is invalid.", requestId:res.getHeader("X-Request-Id") } });
      return;
    }
    const userId = (res.locals.auth as { identity: { id: string } }).identity.id;
    return service.refresh(userId, id(req, "organizationId"), id(req, "projectId"));
  }));
  return router;
}
