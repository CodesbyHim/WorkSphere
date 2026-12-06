import { Router } from "express";
import type { DependencyChecks } from "../dependencies/index.js";
import { createHealthRoutes } from "./health.routes.js";

export function createRoutes(checks: DependencyChecks, isReady: () => boolean) {
  const router = Router();

  router.use(createHealthRoutes(checks, isReady));
  router.get("/api/v1", (_req, res) => {
    res.json({ name: "WorkSphere API", version: "v1" });
  });

  return router;
}
