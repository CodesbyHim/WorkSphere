import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createOrganizationService, DomainError } from "../organizations/service.js";
import { memberCursor, memberListQuery, memberReview, organizationPageCursor, organizationPageQuery } from "../organizations/membership-contract.js";
import { roles } from "../authorization/policy.js";
import { invitationAcceptance, invitationCreation } from "../organizations/invitation-contract.js";
import { allowAuthAttempt, digestAttemptKey } from "../identity/attempt-limit.js";
import type { AuthDependencies, PublishAccessChange } from "./auth.routes.js";

export function createOrganizationRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment,
  { redis, ensureRedisReady, integrations }: Pick<AuthDependencies, "redis" | "ensureRedisReady" | "integrations">,
  publish?: PublishAccessChange) {
  const router = Router(); const service = createOrganizationService(prisma, integrations); const auth = requireAuthentication(sessions);
  const name = z.string().trim().min(1).max(120).refine(value => !value.includes("\0"));
  const params = z.object({ organizationId: z.string().uuid() });
  const body = <T>(schema: z.ZodType<T>, req: Request, res: Response): T | null => {
    const parsed = schema.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: { code: "INVALID_BODY", message: "Request body is invalid.", requestId: res.getHeader("X-Request-Id") } }); return null; } return parsed.data;
  };
  const run = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
    try { const data = await fn(req, res); if (data === undefined) return; res.status(status).json(data); }
    catch (e) { if (e instanceof DomainError) res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: res.getHeader("X-Request-Id") } }); else next(e); }
  };
  const user = (res: Response): string => res.locals.auth.identity.id; const requestId = (res: Response) => String(res.getHeader("X-Request-Id"));
  const orgId = (req: Request) => { const p = params.safeParse(req.params); if (!p.success) throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data.organizationId.toLowerCase(); };
  const uuidParam = (req: Request, key: string) => { const p = z.string().uuid().safeParse(req.params[key]); if (!p.success) throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data; };
  const page = (req: Request, scope: readonly string[]) => {
    const parsed = organizationPageQuery.safeParse(req.query);
    const invalid = () => new DomainError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
    if (!parsed.success) throw invalid();
    const { cursor, limit } = parsed.data;
    const cursors = organizationPageCursor(config.AUTH_JWT_SECRET, [...scope, limit]);
    const after = cursor ? cursors.decode(cursor) : undefined;
    if (cursor && !after) throw invalid();
    return { after, limit, encode: cursors.encode };
  };
  const accessChanged = (organizationId: string) => publish?.({ version: 1, type: "access.changed", organizationId });
  const invitationLimit = async (res: Response, key: string, max: number) => {
    let allowed: boolean;
    try { allowed = await allowAuthAttempt(redis, ensureRedisReady, `invitation:${key}`, max); }
    catch { throw new DomainError(503, "AUTH_UNAVAILABLE", "Invitation service is temporarily unavailable."); }
    if (!allowed) {
      res.set("Retry-After", "60");
      throw new DomainError(429, "RATE_LIMITED", "Too many attempts.");
    }
  };
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(auth);
  router.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    const authSession = res.locals.auth as { sessionId: string } | undefined;
    const proof = authSession ? createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${authSession.sessionId}`).digest("base64url") : "";
    const cookieValue = req.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("ws_csrf="))?.slice(8) ?? "";
    const headerValue = req.get("X-CSRF-Token") ?? "";
    const same = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
    if (req.get("Origin") !== config.AUTH_TRUSTED_ORIGIN || !req.is("application/json") || !same(proof, headerValue) || !same(proof, cookieValue)) {
      res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.", requestId: res.getHeader("X-Request-Id") } }); return;
    }
    next();
  });
  router.get("/", run(async (req, res) => { const p = page(req, ["organization-directory:v1", user(res)]); const rows = await service.list(user(res), p.after, p.limit); return {
    data: rows.slice(0, p.limit).map(({ memberships, ...organization }) => ({ ...organization, membership: memberships[0] ?? null })),
    nextCursor: rows.length > p.limit ? p.encode(rows[p.limit - 1].id) : null,
  }; }));
  router.post("/", run(async (req, res) => { const b = body(z.object({ name }).strict(), req, res); if (!b) return; return { organization: await service.create(user(res), b.name, requestId(res)) }; }, 201));
  router.get("/:organizationId", run(async (req, res) => ({ organization: await service.get(user(res), orgId(req)) })));
  router.patch("/:organizationId", run(async (req, res) => { const b = body(z.object({ name: name.optional(), slug: z.string().trim().min(1).max(100).optional() }).strict().refine(v => Object.keys(v).length > 0), req, res); if (!b) return; return { organization: await service.update(user(res), orgId(req), b, requestId(res)) }; }));
  router.get("/:organizationId/memberships", run(async (req, res) => {
    const organizationId = orgId(req);
    const parsed = memberListQuery.safeParse(req.query);
    if (!parsed.success) throw new DomainError(400, "INVALID_QUERY", "Membership filters or cursor are invalid.");
    const filters = parsed.data;
    const cursors = memberCursor(config.AUTH_JWT_SECRET, organizationId, filters);
    const cursor = filters.cursor ? cursors.decode(filters.cursor) : undefined;
    if (filters.cursor && !cursor) throw new DomainError(400, "INVALID_QUERY", "Membership cursor is invalid for this directory.");
    const rows = await service.memberships(user(res), organizationId, { ...filters, cursor });
    return { data: rows.slice(0, filters.limit), nextCursor: rows.length > filters.limit ? cursors.encode(rows[filters.limit - 1].id) : null };
  }));
  router.patch("/:organizationId/memberships/:membershipId", run(async (req, res) => {
    const b = body(z.strictObject({ role: z.enum(roles), expected: memberReview }), req, res);
    if (!b) return;
    const organizationId = orgId(req);
    const membership = await service.changeRole(user(res), organizationId, uuidParam(req, "membershipId"), b.role, b.expected, requestId(res));
    if (b.expected.role !== membership.role) accessChanged(organizationId);
    return { membership };
  }));
  router.delete("/:organizationId/memberships/:membershipId", run(async (req, res) => {
    const b = body(z.strictObject({ expected: memberReview }), req, res);
    if (!b) return;
    const organizationId = orgId(req);
    await service.remove(user(res), organizationId, uuidParam(req, "membershipId"), b.expected, requestId(res));
    accessChanged(organizationId);
    res.status(204).end();
  }));
  router.post("/:organizationId/ownership-transfer", run(async (req, res) => {
    const b = body(z.strictObject({
      membershipId: z.uuid(), password: z.string().max(256),
      expected: z.strictObject({ actorMembershipId: z.uuid(), actor: memberReview, target: memberReview }),
    }), req, res);
    if (!b) return;
    const organizationId = orgId(req);
    const userId = user(res);
    let allowed: boolean;
    try {
      allowed = await allowAuthAttempt(redis, ensureRedisReady, `transfer:account:${digestAttemptKey(userId)}`, 5);
    } catch {
      throw new DomainError(503, "AUTH_UNAVAILABLE", "Credential verification is temporarily unavailable.");
    }
    if (!allowed) {
      res.set("Retry-After", "60");
      throw new DomainError(429, "RATE_LIMITED", "Too many attempts.");
    }
    const membership = await service.transfer(userId, res.locals.auth.sessionId, organizationId, b.membershipId, b.expected, b.password, requestId(res));
    accessChanged(organizationId);
    return { membership };
  }));
  router.get("/:organizationId/invitations", run(async (req, res) => {
    const organizationId = orgId(req);
    const p = page(req, ["invitation-directory:v1", organizationId]);
    const rows = await service.invitations(user(res), organizationId, p.after, p.limit);
    return { data: rows.slice(0, p.limit), nextCursor: rows.length > p.limit ? p.encode(rows[p.limit - 1].id) : null };
  }));
  router.post("/:organizationId/invitations", run(async (req, res) => {
    const input = body(invitationCreation, req, res);
    if (!input) return;
    const organizationId = orgId(req);
    const actorId = user(res);
    const result = await service.invite(actorId, organizationId, input.email, input.role, requestId(res), async () => {
      await invitationLimit(res, `issue:account:${digestAttemptKey(actorId)}`, 20);
      await invitationLimit(res, `issue:tenant:${digestAttemptKey(organizationId)}`, 30);
    });
    const { token, ...response } = result;
    return { ...response, ...(config.NODE_ENV !== "production" && token ? { token } : {}),
      invitationOrigin: new URL(config.AUTH_TRUSTED_ORIGIN).origin };
  }, 201));
  router.delete("/:organizationId/invitations/:invitationId", run(async (req, res) => ({ invitation: await service.revoke(user(res), orgId(req), uuidParam(req, "invitationId"), requestId(res)) })));
  router.post("/invitations/accept", run(async (req, res) => {
    const actorId = user(res);
    await invitationLimit(res, `accept:account:${digestAttemptKey(actorId)}`, 20);
    const input = body(invitationAcceptance, req, res);
    if (!input) return;
    await invitationLimit(res, `accept:token:${digestAttemptKey(input.token)}`, 10);
    const membership = await service.accept(actorId, input.token, requestId(res));
    accessChanged(membership.organizationId);
    return { membership };
  }));
  return router;
}
