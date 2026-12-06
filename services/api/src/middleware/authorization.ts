import type { RequestHandler } from "express";
import type { createSessionService } from "../identity/sessions.js";
import { AuthenticationError } from "../identity/credentials.js";
import { AuthorizationError, type createOrganizationAuthorization } from "../authorization/organization.js";
import type { OrganizationPermission } from "../authorization/policy.js";

const fail = (res: Parameters<RequestHandler>[1], status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message, requestId: res.getHeader("X-Request-Id") } });

export function requireAuthentication(sessions: ReturnType<typeof createSessionService>): RequestHandler {
  return async (req, res, next) => {
    try {
      const token = req.get("cookie")?.split(";").map((part) => part.trim())
        .find((part) => part.startsWith("ws_access="))?.slice("ws_access=".length);
      if (!token) throw new AuthenticationError();
      res.locals.auth = await sessions.authenticate(token);
      next();
    } catch (error) {
      if (error instanceof AuthenticationError) fail(res, 401, "AUTHENTICATION_FAILED", "Authentication failed.");
      else next(error);
    }
  };
}

export function requireOrganizationPermission(
  authorization: ReturnType<typeof createOrganizationAuthorization>, permission: OrganizationPermission,
  organizationParam = "organizationId",
): RequestHandler {
  return async (req, res, next) => {
    const auth = res.locals.auth as Awaited<ReturnType<ReturnType<typeof createSessionService>["authenticate"]>> | undefined;
    if (!auth) { fail(res, 401, "AUTHENTICATION_FAILED", "Authentication failed."); return; }
    try {
      const value = req.params[organizationParam];
      res.locals.organization = await authorization.authorize(auth.identity.id, typeof value === "string" ? value : "", permission);
      next();
    } catch (error) {
      if (error instanceof AuthorizationError) {
        fail(res, error.status, error.status === 404 ? "NOT_FOUND" : "FORBIDDEN", error.message);
      } else next(error);
    }
  };
}
