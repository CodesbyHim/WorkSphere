import { Router } from "express";
import type { DependencyChecks } from "../dependencies/index.js";

async function availability(check: () => Promise<boolean>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), 2_000);
    });
    return await Promise.race([check(), deadline]) ? "available" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

export function createHealthRoutes(checks: DependencyChecks, isReady: () => boolean) {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });

  router.get("/ready", async (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!isReady()) {
      next({ type: "api.not-ready" });
      return;
    }

    const id = res.getHeader("X-Request-Id") as string;
    const [postgres, redis, analytics] = await Promise.all([
      availability(checks.postgres),
      availability(checks.redis),
      availability(() => checks.analytics(id)),
    ]);
    const dependencies = { postgres, redis, analytics };
    if (!isReady() || postgres !== "available" || redis !== "available") {
      res.locals.dependencies = dependencies;
      next({ type: "api.not-ready" });
      return;
    }
    res.json({ status: "ready", dependencies });
  });

  return router;
}
