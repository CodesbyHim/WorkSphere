import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request, type RequestHandler, type Response } from "express";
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
import type { IdentityEmailRuntime } from "../email/identity-intake.js";
import { createIdentityChallengePolicy } from "../identity/challenge-policy.js";
import { createIdentityAdmission, IdentityAdmissionUnavailableError } from "../identity/challenge-admission.js";
import { createAccountEmailVerification, invalidEmailProof } from "../identity/account-email-verification.js";
import { canonicalIdentityRecipient, isCanonicalIdentityToken } from "../identity/challenge-secrets.js";
import { isValidPasswordLength, PasswordVerificationBusyError } from "../identity/password.js";
import { createRegistration } from "../identity/registration.js";
import { createPasswordRecovery } from "../identity/password-recovery.js";
import { createAccountSettings } from "../identity/account-settings.js";

export type PublishAccessChange = (event: { version: 1; type: "access.changed"; organizationId: string }) => void;

export interface AuthDependencies {
  sessions: ReturnType<typeof createSessionService>;
  redis: Redis;
  ensureRedisReady: () => Promise<void>;
  config: ApiEnvironment;
  prisma?: PrismaClient;
  pool?: Pool;
  integrations?: IntegrationEnvironment;
  identityEmail?: IdentityEmailRuntime;
}
const loginBody = z.object({ email: z.string().max(320), password: z.string() }).strict();
const displayName = z.string().trim().min(1).max(120).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value));
const accountUpdate = z.strictObject({ displayName: displayName.refine(value => !/\p{Cs}/u.test(value)) });
const currentPasswordBody = z.strictObject({ currentPassword: z.string().refine(isValidPasswordLength) });
const passwordChange = currentPasswordBody.extend({ newPassword: z.string().refine(isValidPasswordLength) });
const cookie = (req: Request, name: string) => req.get("cookie")?.split(";").map((part) => part.trim())
  .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
const csrfValue = (secret: string, sessionId: string) => createHmac("sha256", Buffer.from(secret, "base64url"))
  .update(`csrf:${sessionId}`).digest("base64url");
const equal = (a: string, b: string) => {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createAuthRoutes({ sessions, redis, ensureRedisReady, config, prisma, integrations, identityEmail }: AuthDependencies,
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
  const requireOrigin: RequestHandler = (req, res, next) => { if (guard(req, res)) next(); };
  const authSession = (res: Response) => {
    const { identity, sessionId } = res.locals.auth as Awaited<ReturnType<typeof sessions.authenticate>>;
    return { userId: identity.id, sessionId };
  };
  const requireCsrf: RequestHandler = (req, res, next) => {
    const proof = csrfValue(config.AUTH_JWT_SECRET, authSession(res).sessionId);
    if (!equal(req.get("X-CSRF-Token") ?? "", proof) || !equal(cookie(req, "ws_csrf") ?? "", proof)) {
      fail(res, 403, "REQUEST_REJECTED", "Request rejected."); return;
    }
    next();
  };
  const invalid = (res: Response) => fail(res, 400, "INVALID_BODY", "Request body is invalid.");
  const denied = (res: Response) => { res.set("Retry-After", "60"); fail(res, 429, "RATE_LIMITED", "Too many attempts."); };
  const identityFailure = (error: unknown, res: Response, next: Parameters<RequestHandler>[2]) => {
    if (error instanceof AuthenticationError) unauthorized(res);
    else if (error instanceof DomainError) fail(res, error.status, error.code, error.message);
    else if (error instanceof IdentityAdmissionUnavailableError || error instanceof PasswordVerificationBusyError) {
      res.set("Retry-After", "60"); fail(res, 503, "AUTH_UNAVAILABLE", "Authentication temporarily unavailable.");
    } else next(error);
  };
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const verification = prisma && identityEmail?.enabled && integrations?.ACCOUNT_EMAIL_VERIFICATION_ENABLED &&
    createAccountEmailVerification(prisma, identityEmail);
  const admission = createIdentityAdmission(redis, ensureRedisReady, createIdentityChallengePolicy(), identityEmail?.secrets ?? {
    admissionFingerprint: (scope, value) => createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url"))
      .update(JSON.stringify(["worksphere:identity-admission:v1", scope, value])).digest("hex"),
  });
  const registration = prisma && identityEmail?.enabled && integrations?.REGISTRATION_ENABLED &&
    createRegistration(prisma, identityEmail);
  const recovery = prisma && identityEmail?.enabled && integrations?.PASSWORD_RECOVERY_ENABLED &&
    createPasswordRecovery(prisma, identityEmail);
  const account = prisma && createAccountSettings(prisma, { recovery: Boolean(recovery), verification: Boolean(verification) }, identityEmail);
  if (account) {
    router.get("/account", requireAuth, async (_req, res, next) => {
      try { res.json({ account: await account.read(authSession(res)) }); }
      catch (error) { identityFailure(error, res, next); }
    });
    router.patch("/account", requireOrigin, requireAuth, requireCsrf, async (req, res, next) => {
      const input = accountUpdate.safeParse(req.body);
      if (!input.success) { invalid(res); return; }
      const session = authSession(res);
      if (!await limit(`profile:account:${digestAttemptKey(session.userId)}`, 20, res)) return;
      try {
        res.json({ account: await account.update(session, input.data.displayName, String(res.getHeader("X-Request-Id"))) });
      } catch (error) { identityFailure(error, res, next); }
    });
    router.post("/account/password", requireOrigin, requireAuth, requireCsrf, async (req, res, next) => {
      const input = passwordChange.safeParse(req.body);
      if (!input.success) { invalid(res); return; }
      const session = authSession(res);
      try {
        if (!await admission.admitPasswordWork(session.userId, { remoteAddress: req.socket.remoteAddress })) { denied(res); return; }
        await account.changePassword(session, input.data, String(res.getHeader("X-Request-Id")));
        clear(res);
        res.status(204).end();
      } catch (error) { identityFailure(error, res, next); }
    });
  }
  async function hasBrowserSession(req: Request) {
    const access = cookie(req, "ws_access");
    if (access && await sessions.authenticate(access).catch((error: unknown) => {
      if (!(error instanceof AuthenticationError)) throw error;
      return false;
    })) return true;
    const refresh = cookie(req, "ws_refresh");
    return Boolean(refresh && await sessions.hasRefreshableSession(refresh));
  }
  const publicEmail = z.strictObject({ email: z.string().max(320) });
  const publicToken = z.strictObject({ token: z.string() });
  const registrationCompletion = publicToken.extend({
    displayName,
    password: z.string().refine(isValidPasswordLength),
  });
  function publicProofRoutes<T extends { token: string }>(flow: string, completionBody: z.ZodType<T>,
    service: false | undefined | { request(address: string, requestId: string): Promise<void>;
      check(token: string): Promise<{ email: string } | { userId: string }>; complete(input: T, requestId: string): Promise<void> },
    completed: (res: Response) => void, sessionMessage: string) {
    for (const operation of ["request", "check", "complete"] as const) {
      router.post(`/${flow}/${operation}`, async (req, res, next) => {
        if (!service) { fail(res, 404, "NOT_FOUND", "Route not found."); return; }
        if (!guard(req, res)) return;
        const invalid = () => fail(res, 400, "INVALID_BODY", "Request body is invalid.");
        const limited = () => { res.set("Retry-After", "60"); fail(res, 429, "RATE_LIMITED", "Too many attempts."); };
        const peer = req.socket.remoteAddress;
        try {
          if (operation === "request") {
            const parsed = publicEmail.safeParse(req.body);
            const address = parsed.success && canonicalIdentityRecipient(parsed.data.email);
            if (!address) { invalid(); return; }
            const admitted = await admission.admitPublicIntake(peer, address);
            if (admitted === "limited") { limited(); return; }
            if (admitted === "admitted") await service.request(address, String(res.getHeader("X-Request-Id")));
            res.status(202).json({ accepted: true });
          } else {
            const completion = operation === "complete" ? completionBody.safeParse(req.body) : undefined;
            const parsed = completion ?? publicToken.safeParse(req.body);
            if (!parsed.success) { invalid(); return; }
            const { token } = parsed.data;
            if (!await admission.admitProof(peer, completion ? token : undefined)) { limited(); return; }
            if (!isCanonicalIdentityToken(token)) throw invalidEmailProof();
            if (completion?.success && await hasBrowserSession(req)) {
              fail(res, 409, "SESSION_ACTIVE", sessionMessage); return;
            }
            const subject = await service.check(token);
            if (!await admission.admitProofSubject(subject)) { limited(); return; }
            if (completion?.success) {
              if (!await admission.admitPasswordWork()) { limited(); return; }
              await service.complete(completion.data, String(res.getHeader("X-Request-Id")));
              completed(res);
            } else res.status(204).end();
          }
        } catch (error) {
          if (error instanceof DomainError) fail(res, error.status, error.code, error.message);
          else if (error instanceof IdentityAdmissionUnavailableError || error instanceof PasswordVerificationBusyError) {
            res.set("Retry-After", "60"); fail(res, 503, "AUTH_UNAVAILABLE", "Authentication temporarily unavailable.");
          } else next(error);
        }
      });
    }
  }
  publicProofRoutes("registration", registrationCompletion, registration && { ...registration,
    check: async token => ({ email: await registration.check(token) }),
  }, res => { res.status(201).json({ registered: true }); }, "Sign out before creating an account.");
  publicProofRoutes("password-reset", publicToken.extend({ newPassword: z.string().refine(isValidPasswordLength) }),
    recovery, res => { res.status(204).end(); }, "Sign out or use a private window to reset your password.");
  const verificationPath = "/account/email-verification";
  router.use(verificationPath, (_req, res, next) => {
    res.set("Referrer-Policy", "no-referrer");
    if (!verification) { fail(res, 404, "NOT_FOUND", "Route not found."); return; }
    next();
  });
  const proofBody = z.strictObject({ token: z.string() });
  for (const operation of ["request", "complete"] as const) {
    router.post(`${verificationPath}/${operation}`, requireOrigin, requireAuth, requireCsrf, async (req, res, next) => {
      if (!verification) return;
      const session = authSession(res);
      try {
        if (operation === "request") {
          const parsed = currentPasswordBody.safeParse(req.body);
          if (!parsed.success) { invalid(res); return; }
          if (!await admission.admitPasswordWork(session.userId)) { denied(res); return; }
          await verification.request(session, parsed.data.currentPassword);
          res.status(202).json({ accepted: true });
        } else {
          const parsed = proofBody.safeParse(req.body);
          if (!parsed.success) { invalid(res); return; }
          if (!await admission.admitProof(req.socket.remoteAddress, parsed.data.token) ||
              !await admission.admitProofSubject(session)) { denied(res); return; }
          if (!isCanonicalIdentityToken(parsed.data.token)) throw invalidEmailProof();
          await verification.complete(session, parsed.data.token, String(res.getHeader("X-Request-Id")));
          res.status(204).end();
        }
      } catch (error) { identityFailure(error, res, next); }
    });
  }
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
      if (await hasBrowserSession(req)) {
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
