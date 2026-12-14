import { Router } from "express";
import type { DependencyChecks } from "../dependencies/index.js";
import { createHealthRoutes } from "./health.routes.js";
import { createAuthRoutes, type AuthDependencies } from "./auth.routes.js";
import { createOrganizationRoutes } from "./organizations.routes.js";
import { createProjectRoutes } from "./projects.routes.js";
import { createWorkRoutes } from "./work.routes.js";
import { createNotificationRoutes } from "./notifications.routes.js";
import { createStreamRoutes } from "./streams.routes.js";
import { createAnalyticsRoutes } from "./analytics.routes.js";
import { createAuditRoutes } from "./audit.routes.js";
import type { createInvalidationTransport } from "../realtime/transport.js";
import type { createStreams } from "../realtime/streams.js";

export function createRoutes(checks: DependencyChecks, isReady: () => boolean, auth?: AuthDependencies,
  realtime?: { transport: ReturnType<typeof createInvalidationTransport>; streams: ReturnType<typeof createStreams> }) {
  const router = Router();

  router.use(createHealthRoutes(checks, isReady));
  if (auth) router.use("/api/v1/auth", createAuthRoutes(auth, realtime?.transport.publish));
  if (auth?.prisma) router.use("/api/v1/organizations", createOrganizationRoutes(auth.prisma, auth.sessions, auth.config, auth,
    realtime?.transport.publish));
  if (auth?.prisma) router.use("/api/v1", createProjectRoutes(auth.prisma, auth.sessions, auth.config,
    realtime?.transport.publish));
  if (auth?.prisma) router.use("/api/v1", createAuditRoutes(auth.prisma, auth.sessions, auth.config.AUTH_JWT_SECRET));
  if (auth?.prisma) router.use("/api/v1", createWorkRoutes(auth.prisma, auth.sessions, auth.config, realtime?.transport.publish));
  if (auth?.prisma) router.use("/api/v1", createNotificationRoutes(auth.prisma, auth.sessions, auth.config,
    auth.redis, auth.ensureRedisReady, realtime?.transport.publish));
  if (auth?.prisma && realtime) router.use("/api/v1", createStreamRoutes(auth.prisma, auth.sessions, auth.config,
    realtime.streams, auth.redis, auth.ensureRedisReady));
  if (auth?.prisma) router.use("/api/v1", createAnalyticsRoutes(auth.prisma, auth.sessions, auth.config,
    auth.redis, auth.ensureRedisReady));
  router.get("/api/v1", (_req, res) => {
    res.json({ name: "WorkSphere API", version: "v1" });
  });

  return router;
}
