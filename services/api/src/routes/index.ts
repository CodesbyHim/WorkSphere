import { Router } from "express";
import { createHealthRoutes } from "./health.routes.js";

export function createRoutes(isReady: () => boolean) {
  const router = Router();

  router.use(createHealthRoutes(isReady));
  router.get("/api/v1", (_req, res) => {
    res.json({ name: "WorkSphere API", version: "v1" });
  });

  return router;
}
