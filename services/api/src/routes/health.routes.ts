import { Router } from "express";

export function createHealthRoutes(isReady: () => boolean) {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });

  router.get("/ready", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!isReady()) {
      next({ type: "api.not-ready" });
      return;
    }

    res.json({ status: "ready" });
  });

  return router;
}
