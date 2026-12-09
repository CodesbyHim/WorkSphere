import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { ProjectError } from "../projects/errors.js";
import { createNotificationService } from "../notifications/service.js";
import type { Redis } from "ioredis";

const uuid = z.string().uuid();
export function createNotificationRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>,
  config: ApiEnvironment, redis: Redis, ensureRedisReady: () => Promise<void>,
  publish?: Parameters<typeof createNotificationService>[1]) {
  const router = Router();
  const service = createNotificationService(prisma, publish);
  const run = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).then(value => { if (value !== undefined && !res.headersSent) res.json(value); }).catch(error => {
      if (error instanceof ProjectError) res.status(error.status).json({ error: { code: error.code, message: error.message,
        requestId: res.getHeader("X-Request-Id") } }); else next(error);
    });
  };
  const id = (req: Request, name: string) => {
    const parsed = uuid.safeParse(req.params[name]);
    if (!parsed.success) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    return parsed.data;
  };
  const user = (res: Response) => (res.locals.auth as { identity: { id: string } }).identity.id;
  const reject = (res: Response) => res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.",
    requestId: res.getHeader("X-Request-Id") } });
  router.use(requireAuthentication(sessions));
  router.get("/organizations/:organizationId/notifications", run(async (req, res) => {
    const query = z.object({ cursor: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict().safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: { code: "INVALID_BODY", message: "Request body is invalid.",
      requestId: res.getHeader("X-Request-Id") } });
    return service.list(user(res), id(req, "organizationId"), query.data.cursor, query.data.limit);
  }));
  router.get("/organizations/:organizationId/notifications/unread-count", run(async (req, res) =>
    service.unreadCount(user(res), id(req, "organizationId"))));
  router.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    const sessionId = (res.locals.auth as { sessionId: string }).sessionId;
    const proof = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url"))
      .update(`csrf:${sessionId}`).digest("base64url");
    const cookie = req.get("cookie")?.split(";").map(value => value.trim())
      .find(value => value.startsWith("ws_csrf="))?.slice(8) ?? "";
    const header = req.get("X-CSRF-Token") ?? "";
    const same = (value: string) => { const a = Buffer.from(value), b = Buffer.from(proof);
      return a.length === b.length && timingSafeEqual(a, b); };
    if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") ||
      !same(cookie) || !same(header)) { reject(res); return; }
    next();
  });
  router.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    void (async () => {
      try {
        await ensureRedisReady();
        const userId = user(res);
        const script = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n";
        const attempts = Number(await redis.eval(script, 1, `auth:notification:${userId}`));
        if (attempts > 120) { res.set("Retry-After", "60").status(429).json({ error: {
          code: "RATE_LIMITED", message: "Too many attempts.", requestId: res.getHeader("X-Request-Id") } }); return; }
        next();
      } catch { res.status(503).json({ error: { code: "AUTH_UNAVAILABLE",
        message: "Authentication temporarily unavailable.", requestId: res.getHeader("X-Request-Id") } }); }
    })();
  });
  const mutate = (action: "read" | "dismiss") => run(async (req, res) => {
    if (!z.object({}).strict().safeParse(req.body).success) return res.status(400).json({ error: {
      code: "INVALID_BODY", message: "Request body is invalid.", requestId: res.getHeader("X-Request-Id") } });
    return service.mark(user(res), id(req, "organizationId"), id(req, "notificationId"), action);
  });
  router.post("/organizations/:organizationId/notifications/:notificationId/read", mutate("read"));
  router.post("/organizations/:organizationId/notifications/:notificationId/dismiss", mutate("dismiss"));
  return router;
}
