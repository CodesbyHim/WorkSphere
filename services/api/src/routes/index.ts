import { Router } from "express";
import type { DependencyChecks } from "../dependencies/index.js";
import { createHealthRoutes } from "./health.routes.js";
import { createAuthRoutes, type AuthDependencies } from "./auth.routes.js";

export function createRoutes(checks: DependencyChecks, isReady: () => boolean, auth?: AuthDependencies) {
  const router = Router();

  router.use(createHealthRoutes(checks, isReady));
  if (auth) router.use("/api/v1/auth", createAuthRoutes(auth));
  router.get("/api/v1", (_req, res) => {
    res.json({ name: "WorkSphere API", version: "v1" });
  });

  return router;
}
