import { Router } from "express";
import type { DependencyChecks } from "../dependencies/index.js";
import { createHealthRoutes } from "./health.routes.js";
import { createAuthRoutes, type AuthDependencies } from "./auth.routes.js";
import { createOrganizationRoutes } from "./organizations.routes.js";
import { createProjectRoutes } from "./projects.routes.js";
import { createWorkRoutes } from "./work.routes.js";

export function createRoutes(checks: DependencyChecks, isReady: () => boolean, auth?: AuthDependencies) {
  const router = Router();

  router.use(createHealthRoutes(checks, isReady));
  if (auth) router.use("/api/v1/auth", createAuthRoutes(auth));
  if (auth?.prisma) router.use("/api/v1/organizations", createOrganizationRoutes(auth.prisma, auth.sessions, auth.config));
  if (auth?.prisma) router.use("/api/v1", createProjectRoutes(auth.prisma, auth.sessions, auth.config));
  if (auth?.prisma) router.use("/api/v1", createWorkRoutes(auth.prisma, auth.sessions, auth.config));
  router.get("/api/v1", (_req, res) => {
    res.json({ name: "WorkSphere API", version: "v1" });
  });

  return router;
}
