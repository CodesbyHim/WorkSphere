import { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { createStreams } from "../realtime/streams.js";
import { requireAuthentication } from "../middleware/authorization.js";
import type { Redis } from "ioredis";
import { createHash } from "node:crypto";

export function createStreamRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>,
  config: ApiEnvironment, streams: ReturnType<typeof createStreams>, redis: Redis,
  ensureRedisReady: () => Promise<void>) {
  const router = Router();
  router.get("/organizations/:organizationId/events", requireAuthentication(sessions), async (req, res, next) => {
    try {
      const parsed = z.string().uuid().safeParse(req.params.organizationId);
      const origin = req.get("Origin");
      if (origin && origin !== config.AUTH_TRUSTED_ORIGIN || req.get("Sec-Fetch-Site") === "cross-site") {
        res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.",
          requestId: res.getHeader("X-Request-Id") } }); return;
      }
      if (!parsed.success) { res.status(404).json({ error: { code: "NOT_FOUND", message: "Resource not found.",
        requestId: res.getHeader("X-Request-Id") } }); return; }
      const userId = (res.locals.auth as { identity: { id: string } }).identity.id;
      try {
        await ensureRedisReady();
        const ip = createHash("sha256").update(req.ip ?? req.socket.remoteAddress ?? "unknown").digest("hex");
        const script = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n";
        const [userAttempts, ipAttempts] = await Promise.all([
          redis.eval(script, 1, `auth:sse:user:${userId}`), redis.eval(script, 1, `auth:sse:ip:${ip}`),
        ]);
        if (Number(userAttempts) > 30 || Number(ipAttempts) > 100) {
          res.set("Retry-After", "60").status(429).json({ error: { code: "RATE_LIMITED", message: "Too many attempts.",
            requestId: res.getHeader("X-Request-Id") } }); return;
        }
      } catch { res.status(503).json({ error: { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable.",
        requestId: res.getHeader("X-Request-Id") } }); return; }
      const membership = await prisma.membership.findFirst({ where: { organizationId: parsed.data, userId,
        removedAt: null, user: { disabledAt: null }, organization: { archivedAt: null } }, select: { id: true } });
      if (!membership) { res.status(404).json({ error: { code: "NOT_FOUND", message: "Resource not found.",
        requestId: res.getHeader("X-Request-Id") } }); return; }
      streams.open(req, res, parsed.data);
    } catch (error) { next(error); }
  });
  return router;
}
