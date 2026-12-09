import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { createOrganizationService, DomainError } from "../organizations/service.js";

export function createOrganizationRoutes(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment,
  publish?: (event: { version: 1; type: "access.changed"; organizationId: string }) => void) {
  const router = Router(); const service = createOrganizationService(prisma); const auth = requireAuthentication(sessions);
  const name = z.string().trim().min(1).max(120); const params = z.object({ organizationId: z.string().uuid() });
  const body = <T>(schema: z.ZodType<T>, req: Request, res: Response): T | null => {
    const parsed = schema.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: { code: "INVALID_BODY", message: "Request body is invalid.", requestId: res.getHeader("X-Request-Id") } }); return null; } return parsed.data;
  };
  const run = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
    try { const data = await fn(req, res); if (data === undefined) return; res.status(status).json(data); }
    catch (e) { if (e instanceof DomainError) res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: res.getHeader("X-Request-Id") } }); else next(e); }
  };
  const user = (res: Response) => res.locals.auth.identity.id; const requestId = (res: Response) => String(res.getHeader("X-Request-Id"));
  const orgId = (req: Request) => { const p = params.safeParse(req.params); if (!p.success) throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data.organizationId; };
  const uuidParam = (req: Request, key: string) => { const p = z.string().uuid().safeParse(req.params[key]); if (!p.success) throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data; };
  const page = (req: Request) => ({ cursor: typeof req.query.cursor === "string" && z.string().uuid().safeParse(req.query.cursor).success ? req.query.cursor : undefined,
    limit: Math.min(100, Math.max(1, Number.isInteger(Number(req.query.limit)) ? Number(req.query.limit) : 50)) });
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
  router.get("/", run(async (req, res) => { const p = page(req); const rows = await service.list(user(res), p.cursor, p.limit); return {
    data: rows.slice(0, p.limit).map(({ memberships, ...organization }) => ({ ...organization, membership: memberships[0] ?? null })),
    nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
  }; }));
  router.post("/", run(async (req, res) => { const b = body(z.object({ name }).strict(), req, res); if (!b) return; return { organization: await service.create(user(res), b.name, requestId(res)) }; }, 201));
  router.get("/:organizationId", run(async (req, res) => ({ organization: await service.get(user(res), orgId(req)) })));
  router.patch("/:organizationId", run(async (req, res) => { const b = body(z.object({ name: name.optional(), slug: z.string().trim().min(1).max(100).optional() }).strict().refine(v => Object.keys(v).length > 0), req, res); if (!b) return; return { organization: await service.update(user(res), orgId(req), b, requestId(res)) }; }));
  router.get("/:organizationId/memberships", run(async (req, res) => { const p = page(req); const rows = await service.memberships(user(res), orgId(req), p.cursor, p.limit); return { data: rows.slice(0, p.limit), nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null }; }));
  router.patch("/:organizationId/memberships/:membershipId", run(async (req, res) => { const b = body(z.object({ role: z.string() }).strict(), req, res); if (!b) return; const organizationId=orgId(req);const membership=await service.changeRole(user(res), organizationId, uuidParam(req, "membershipId"), b.role, requestId(res));publish?.({version:1,type:"access.changed",organizationId});return { membership }; }));
  router.delete("/:organizationId/memberships/:membershipId", run(async (req, res) => { const organizationId=orgId(req);await service.remove(user(res), organizationId, uuidParam(req, "membershipId"), requestId(res));publish?.({version:1,type:"access.changed",organizationId});res.status(204).end(); return undefined; }));
  router.post("/:organizationId/ownership-transfer", run(async (req, res) => { const b = body(z.object({ membershipId: z.string().uuid() }).strict(), req, res); if (!b) return; return { membership: await service.transfer(user(res), orgId(req), b.membershipId, requestId(res)) }; }));
  router.get("/:organizationId/invitations", run(async (req, res) => { const p = page(req); const rows = await service.invitations(user(res), orgId(req), p.cursor, p.limit); return { data: rows.slice(0, p.limit), nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null }; }));
  router.post("/:organizationId/invitations", run(async (req, res) => { const b = body(z.object({ email: z.string().max(320), role: z.string() }).strict(), req, res); if (!b) return; return service.invite(user(res), orgId(req), b.email, b.role, requestId(res)); }, 201));
  router.delete("/:organizationId/invitations/:invitationId", run(async (req, res) => ({ invitation: await service.revoke(user(res), orgId(req), uuidParam(req, "invitationId"), requestId(res)) })));
  router.post("/invitations/accept", run(async (req, res) => { const b = body(z.object({ token: z.string().min(32).max(128) }).strict(), req, res); if (!b) return; return { membership: await service.accept(user(res), b.token, requestId(res)) }; }));
  return router;
}
