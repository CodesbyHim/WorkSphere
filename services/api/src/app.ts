import express from "express";
import { documentation } from "./documentation.js";
import type { DependencyChecks } from "./dependencies/index.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { requestId } from "./middleware/request-id.js";
import { requestMetrics } from "./observability.js";
import { browserCors } from "./middleware/browser-cors.js";
import { createRoutes } from "./routes/index.js";
import type { AuthDependencies } from "./routes/auth.routes.js";
import type { createInvalidationTransport } from "./realtime/transport.js";
import type { createStreams } from "./realtime/streams.js";
import { createResendWebhookRoutes } from "./routes/resend-webhook.routes.js";
import { createAttachmentRoutes } from "./routes/attachments.routes.js";

export function createApp(checks: DependencyChecks, isReady: () => boolean = () => true, auth?: AuthDependencies,
  realtime?: { transport: ReturnType<typeof createInvalidationTransport>; streams: ReturnType<typeof createStreams> }) {
  const app = express();

  app.disable("x-powered-by");
  app.use(requestId);
  app.use(requestMetrics);
  if (auth?.config.API_DOCS_ENABLED === "true") app.use(documentation());
  app.use("/api/v1/auth", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.use(["/api/v1/auth/invitations", "/api/v1/organizations/invitations/accept"], (_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    next();
  });
  if (auth) app.use("/api/v1", browserCors(auth.config.AUTH_TRUSTED_ORIGIN));
  if (auth?.prisma && auth.integrations?.EMAIL_PROVIDER === "resend" && auth.integrations.RESEND_WEBHOOK_SIGNING_SECRET) {
    app.use("/api/v1/webhooks/resend", express.raw({ type: "application/json", limit: "32kb", inflate: false }),
      createResendWebhookRoutes(auth.prisma, auth.redis, auth.ensureRedisReady, auth.integrations.RESEND_WEBHOOK_SIGNING_SECRET!));
  }
  if (auth?.prisma && auth.pool && auth.integrations) app.use("/api/v1",
    createAttachmentRoutes(auth.prisma, auth.pool, auth.sessions, auth.config, auth.integrations));
  app.use("/api/v1/auth/account/email-verification", (_req, res, next) => {
    res.set("Referrer-Policy", "no-referrer");
    if (!auth?.integrations?.ACCOUNT_EMAIL_VERIFICATION_ENABLED || !auth.identityEmail?.enabled || !auth.prisma) {
      next({ type: "route.not-found" }); return;
    }
    next();
  });
  app.use("/api/v1/auth/account", express.json({ limit: "4kb", inflate: false }));
  for (const [path, gate] of [["registration", "REGISTRATION_ENABLED"], ["password-reset", "PASSWORD_RECOVERY_ENABLED"]] as const) {
    app.use(`/api/v1/auth/${path}`, (_req, res, next) => {
      res.set("Referrer-Policy", "no-referrer");
      if (!auth?.integrations?.[gate] || !auth.identityEmail?.enabled || !auth.prisma) {
        next({ type: "route.not-found" }); return;
      }
      next();
    }, express.json({ limit: "4kb", inflate: false }));
  }
  app.use(express.json({ limit: "100kb" }));
  app.use(createRoutes(checks, isReady, auth, realtime));
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
