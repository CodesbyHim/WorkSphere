import express from "express";
import type { DependencyChecks } from "./dependencies/index.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { requestId } from "./middleware/request-id.js";
import { browserCors } from "./middleware/browser-cors.js";
import { createRoutes } from "./routes/index.js";
import type { AuthDependencies } from "./routes/auth.routes.js";
import type { createInvalidationTransport } from "./realtime/transport.js";
import type { createStreams } from "./realtime/streams.js";

export function createApp(checks: DependencyChecks, isReady: () => boolean = () => true, auth?: AuthDependencies,
  realtime?: { transport: ReturnType<typeof createInvalidationTransport>; streams: ReturnType<typeof createStreams> }) {
  const app = express();

  app.disable("x-powered-by");
  app.use(requestId);
  app.use("/api/v1/auth", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.use(["/api/v1/auth/invitations", "/api/v1/organizations/invitations/accept"], (_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    next();
  });
  if (auth) app.use("/api/v1", browserCors(auth.config.AUTH_TRUSTED_ORIGIN));
  app.use(express.json({ limit: "100kb" }));
  app.use(createRoutes(checks, isReady, auth, realtime));
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
