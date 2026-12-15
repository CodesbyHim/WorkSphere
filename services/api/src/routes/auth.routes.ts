import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import { AuthenticationError } from "../identity/credentials.js";
import { normalizeEmail } from "../identity/email.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { allowAuthAttempt, digestAttemptKey } from "../identity/attempt-limit.js";
import { createOrganizationService, DomainError } from "../organizations/service.js";
import { invitationProvisioning } from "../organizations/invitation-contract.js";
import type { IntegrationEnvironment } from "../config/integrations.js";

export type PublishAccessChange = (event: { version: 1; type: "access.changed"; organizationId: string }) => void;

export interface AuthDependencies {
  sessions: ReturnType<typeof createSessionService>;
  redis: Redis;
  ensureRedisReady: () => Promise<void>;
  config: ApiEnvironment;
  prisma?: PrismaClient;
  pool?: Pool;
  integrations?: IntegrationEnvironment;
}
const loginBody = z.object({ email: z.string().max(320), password: z.string() }).strict();
const cookie = (req: Request, name: string) => req.get("cookie")?.split(";").map((part) => part.trim())
  .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
const csrfValue = (secret: string, sessionId: string) => createHmac("sha256", Buffer.from(secret, "base64url"))
  .update(`csrf:${sessionId}`).digest("base64url");
const equal = (a: string, b: string) => {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createAuthRoutes({ sessions, redis, ensureRedisReady, config, prisma, integrations }: AuthDependencies,
  publish?: PublishAccessChange) {
  const router = Router();
  const secure = config.NODE_ENV === "production";
  const base = { httpOnly: true, secure, sameSite: "lax" as const };
  const refreshCookie = { ...base, path: "/api/v1/auth" };
  const clearLegacyRefresh = (res: Response) => res.clearCookie("ws_refresh", { ...base, path: "/api/v1/auth/refresh" });
  const clear = (res: Response) => {
    res.clearCookie("ws_access", { ...base, path: "/api" });
    res.clearCookie("ws_refresh", refreshCookie);
    clearLegacyRefresh(res);
    res.clearCookie("ws_csrf", { ...base, httpOnly: false, path: "/" });
  };
  const issue = (res: Response, result: { accessToken: string; refreshToken: string; sessionId: string; expiresAt: Date }) => {
    clearLegacyRefresh(res);
    res.cookie("ws_access", result.accessToken, { ...base, path: "/api", maxAge: 15 * 60_000 });
    res.cookie("ws_refresh", result.refreshToken, { ...refreshCookie, expires: result.expiresAt });
    res.cookie("ws_csrf", csrfValue(config.AUTH_JWT_SECRET, result.sessionId),
      { ...base, httpOnly: false, path: "/", expires: result.expiresAt });
  };
  const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: {
    code, message, requestId: res.getHeader("X-Request-Id") } });
  const unauthorized = (res: Response) => fail(res, 401, "AUTHENTICATION_FAILED", "Authentication failed.");
  const guard = (req: Request, res: Response) => {
    if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json")) {
      fail(res, 403, "REQUEST_REJECTED", "Request rejected."); return false;
    }
    return true;
  };
  const limit = async (key: string, max: number, res: Response) => {
    try {
      if (!await allowAuthAttempt(redis, ensureRedisReady, key, max)) {
        res.set("Retry-After", "60"); fail(res, 429, "RATE_LIMITED", "Too many attempts."); return false;
      }
      return true;
    } catch { fail(res, 503, "AUTH_UNAVAILABLE", "Authentication temporarily unavailable."); return false; }
  };
  const requireAuth = requireAuthentication(sessions);
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const organizations = prisma && createOrganizationService(prisma, integrations);
  const emailProvisioning = Boolean(organizations && integrations?.INVITATION_VERIFICATION_MODE === "email" && integrations.EMAIL_PROVIDER !== "disabled");
  const manualProvisioning = Boolean(organizations && config.AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING === "true" &&
    (config.NODE_ENV === "development" || config.NODE_ENV === "test"));
  const provisionLimit = async (key: string, max: number) => {
    let allowed: boolean;
    try { allowed = await allowAuthAttempt(redis, ensureRedisReady, `invitation:provision:${key}`, max); }
    catch { throw new DomainError(503, "AUTH_UNAVAILABLE", "Account setup is temporarily unavailable."); }
    if (!allowed) throw new DomainError(429, "RATE_LIMITED", "Too many attempts.");
  };
  router.get("/invitations/capabilities", (_req, res) => {
    res.json({ manualProvisioning });
  });
  router.post("/invitations/provision", async (req, res, next) => {
    if ((!manualProvisioning && !emailProvisioning) || !organizations) {
      fail(res, 404, "NOT_FOUND", "Account setup is unavailable."); return;
    }
    if (!guard(req, res)) return;
    // The Next.js proxy does not forward a trusted client address. This is a
    // transport-peer budget, paired with token, recipient and global hash limits.
    try {
      const peer = digestAttemptKey(req.socket.remoteAddress ?? "unknown");
      await provisionLimit(`peer:${peer}`, 60);
      const parsed = invitationProvisioning.safeParse(req.body);
      if (!parsed.success) { fail(res, 400, "INVALID_BODY", "Request body is invalid."); return; }
      await provisionLimit(`token:${digestAttemptKey(parsed.data.token)}`, 6);
      const access = cookie(req, "ws_access");
      const refresh = cookie(req, "ws_refresh");
      const authenticated = access && await sessions.authenticate(access).catch((error: unknown) => {
        if (!(error instanceof AuthenticationError)) throw error;
        return false;
      });
      if (authenticated || (refresh && await sessions.hasRefreshableSession(refresh))) {
        fail(res, 409, "SESSION_ACTIVE", "Sign out before setting up an account."); return;
      }
      const membership = await organizations.provision(parsed.data, String(res.getHeader("X-Request-Id")), async email => {
        const recipient = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(email).digest("hex");
        await provisionLimit(`recipient:${recipient}`, 6);
        await provisionLimit("hash", 30);
      }, manualProvisioning);
      publish?.({ version: 1, type: "access.changed", organizationId: membership.organizationId });
      res.status(201).json({ provisioned: true });
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.status === 429) res.set("Retry-After", "60");
        fail(res, error.status, error.code, error.message); return;
      }
      next(error);
    }
  });
  router.post("/login", async (req, res, next) => {
    if (!guard(req, res)) return;
    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) { unauthorized(res); return; }
    const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const account = digestAttemptKey(normalizeEmail(parsed.data.email));
    if (!await limit(`login:ip:${digestAttemptKey(ip)}`, 20, res) || !await limit(`login:account:${account}`, 10, res)) return;
    try {
      const result = await sessions.login(parsed.data.email, parsed.data.password, String(res.getHeader("X-Request-Id")));
      issue(res, result);
      res.json({ user: result.identity });
    } catch (error) { if (error instanceof AuthenticationError) unauthorized(res); else next(error); }
  });
  router.post("/refresh", async (req, res, next) => {
    if (!guard(req, res)) return;
    if (!await limit(`refresh:ip:${digestAttemptKey(req.ip ?? req.socket.remoteAddress ?? "unknown")}`, 60, res)) return;
    const token = cookie(req, "ws_refresh");
    if (!token) { unauthorized(res); return; }
    try {
      // The CSRF proof is bound to the session identified by the refresh credential.
      const result = await sessions.refresh(token, String(res.getHeader("X-Request-Id")),
        req.get("X-CSRF-Token") ?? "", cookie(req, "ws_csrf") ?? "");
      issue(res, result);
      res.status(204).end();
    } catch (error) { if (error instanceof AuthenticationError) unauthorized(res); else next(error); }
  });
  router.get("/me", requireAuth, (_req, res) => {
    res.json({ user: res.locals.auth.identity });
  });
  router.post(["/logout", "/refresh/logout"], async (req, res, next) => {
    if (!guard(req, res)) return;
    try {
      const access = cookie(req, "ws_access");
      const auth = access ? await sessions.authenticate(access).catch((error: unknown) => {
        if (!(error instanceof AuthenticationError)) throw error;
      }) : undefined;
      const header = req.get("X-CSRF-Token") ?? "";
      const csrf = cookie(req, "ws_csrf") ?? "";
      const requestId = String(res.getHeader("X-Request-Id"));
      if (auth) {
        const proof = csrfValue(config.AUTH_JWT_SECRET, auth.sessionId);
        if (!equal(header, proof) || !equal(csrf, proof)) {
          fail(res, 403, "REQUEST_REJECTED", "Request rejected."); return;
        }
        await sessions.logout(auth.sessionId, auth.identity.id, requestId);
      } else {
        const refresh = cookie(req, "ws_refresh");
        if (!refresh) { unauthorized(res); return; }
        await sessions.logoutWithRefresh(refresh, requestId, header, csrf);
      }
      clear(res);
      res.status(204).end();
    } catch (error) { if (error instanceof AuthenticationError) unauthorized(res); else next(error); }
  });
  return router;
}
