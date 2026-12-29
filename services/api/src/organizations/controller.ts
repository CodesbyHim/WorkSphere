import { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { roles } from "../authorization/policy.js";
import type { ApiEnvironment } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { allowAuthBudgets, allowAuthAttempt, digestAttemptKey } from "../identity/attempt-limit.js";
import type { createSessionService } from "../identity/sessions.js";
import { invitationAcceptance, invitationCreation } from "../organizations/invitation-contract.js";
import { memberCursor, memberListQuery, memberReview, organizationPageCursor, organizationPageQuery } from "../organizations/membership-contract.js";
import { createOrganizationService, DomainError } from "../organizations/service.js";
import type { AuthDependencies, PublishAccessChange } from "../routes/auth.routes.js";
export function createOrganizationController(prisma: PrismaClient, sessions: ReturnType<typeof createSessionService>, config: ApiEnvironment, { redis, ensureRedisReady, integrations }: Pick<AuthDependencies, "redis" | "ensureRedisReady" | "integrations">, publish?: PublishAccessChange) {
    const service = createOrganizationService(prisma, integrations);
    const name = z.string().trim().min(1).max(120).refine(value => !value.includes("\0"));
    const params = z.object({ organizationId: z.string().uuid() });
    const body = <T>(schema: z.ZodType<T>, req: Request, res: Response): T | null => {
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: { code: "INVALID_BODY", message: "Request body is invalid.", requestId: res.getHeader("X-Request-Id") } });
            return null;
        }
        return parsed.data;
    };
    const run = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = await fn(req, res);
            if (data === undefined)
                return;
            res.status(status).json(data);
        }
        catch (e) {
            if (e instanceof DomainError)
                res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: res.getHeader("X-Request-Id") } });
            else
                next(e);
        }
    };
    const user = (res: Response): string => res.locals.auth.identity.id;
    const requestId = (res: Response) => String(res.getHeader("X-Request-Id"));
    const orgId = (req: Request) => { const p = params.safeParse(req.params); if (!p.success)
        throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data.organizationId.toLowerCase(); };
    const uuidParam = (req: Request, key: string) => { const p = z.string().uuid().safeParse(req.params[key]); if (!p.success)
        throw new DomainError(404, "NOT_FOUND", "Resource not found."); return p.data; };
    const page = (req: Request, scope: readonly string[]) => {
        const parsed = organizationPageQuery.safeParse(req.query);
        const invalid = () => new DomainError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
        if (!parsed.success)
            throw invalid();
        const { cursor, limit } = parsed.data;
        const cursors = organizationPageCursor(config.AUTH_JWT_SECRET, [...scope, limit]);
        const after = cursor ? cursors.decode(cursor) : undefined;
        if (cursor && !after)
            throw invalid();
        return { after, limit, encode: cursors.encode };
    };
    const accessChanged = (organizationId: string) => publish?.({ version: 1, type: "access.changed", organizationId });
    const invitationLimit = async (res: Response, key: string, max: number) => {
        let allowed: boolean;
        try {
            allowed = await allowAuthAttempt(redis, ensureRedisReady, `invitation:${key}`, max);
        }
        catch {
            throw new DomainError(503, "AUTH_UNAVAILABLE", "Invitation service is temporarily unavailable.");
        }
        if (!allowed) {
            res.set("Retry-After", "60");
            throw new DomainError(429, "RATE_LIMITED", "Too many attempts.");
        }
    };
    const listOrganizations = run(async (req, res) => {
        const p = page(req, ["organization-directory:v1", user(res)]);
        const rows = await service.list(user(res), p.after, p.limit);
        return {
            data: rows.slice(0, p.limit).map(({ memberships, ...organization }) => ({ ...organization, membership: memberships[0] ?? null })),
            nextCursor: rows.length > p.limit ? p.encode(rows[p.limit - 1].id) : null,
        };
    });
    const createOrganization = run(async (req, res) => {
        const input = body(z.strictObject({ name, slug: z.string().trim().min(1).max(100).optional(), firstOrganization: z.boolean().optional() }), req, res);
        if (!input) return;
        const key = req.get("Idempotency-Key");
        if ((key !== undefined && (!z.uuid().safeParse(key).success || key !== key.toLowerCase())) || (input.firstOrganization && !key)) {
            throw new DomainError(400, "INVALID_BODY", "Supply a canonical UUID idempotency key.");
        }
        const userId = user(res);
        // Only the transport peer is trusted. A same-origin proxy shares this budget.
        const peer = digestAttemptKey(req.socket.remoteAddress ?? "unknown");
        let admitted: boolean;
        try {
            admitted = await allowAuthBudgets(redis, ensureRedisReady, [
                { key: `organization:{create}:account:${digestAttemptKey(userId)}`, max: 5, windowSeconds: 3600 },
                { key: `organization:{create}:peer:${peer}`, max: 20, windowSeconds: 3600 },
            ]);
        } catch {
            throw new DomainError(503, "AUTH_UNAVAILABLE", "Organization creation is temporarily unavailable.");
        }
        if (!admitted) {
            res.set("Retry-After", "3600");
            throw new DomainError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
        }
        const { organization, replayed } = await service.createOrganization(userId, input, requestId(res), key, res.locals.auth.sessionId);
        res.status(replayed ? 200 : 201).json({ organization });
    });
    const onboarding = run(async (req, res) => ({ onboarding: await service.onboarding(user(res), orgId(req)) }));
    const getOrganization = run(async (req, res) => ({ organization: await service.get(user(res), orgId(req)) }));
    const updateOrganization = run(async (req, res) => { const b = body(z.object({ name: name.optional(), slug: z.string().trim().min(1).max(100).optional() }).strict().refine(v => Object.keys(v).length > 0), req, res); if (!b)
        return; return { organization: await service.update(user(res), orgId(req), b, requestId(res)) }; });
    const listMemberships = run(async (req, res) => {
        const organizationId = orgId(req);
        const parsed = memberListQuery.safeParse(req.query);
        if (!parsed.success)
            throw new DomainError(400, "INVALID_QUERY", "Membership filters or cursor are invalid.");
        const filters = parsed.data;
        const cursors = memberCursor(config.AUTH_JWT_SECRET, organizationId, filters);
        const cursor = filters.cursor ? cursors.decode(filters.cursor) : undefined;
        if (filters.cursor && !cursor)
            throw new DomainError(400, "INVALID_QUERY", "Membership cursor is invalid for this directory.");
        const rows = await service.memberships(user(res), organizationId, { ...filters, cursor });
        return { data: rows.slice(0, filters.limit), nextCursor: rows.length > filters.limit ? cursors.encode(rows[filters.limit - 1].id) : null };
    });
    const updateMembership = run(async (req, res) => {
        const b = body(z.strictObject({ role: z.enum(roles), expected: memberReview }), req, res);
        if (!b)
            return;
        const organizationId = orgId(req);
        const membership = await service.changeRole(user(res), organizationId, uuidParam(req, "membershipId"), b.role, b.expected, requestId(res));
        if (b.expected.role !== membership.role)
            accessChanged(organizationId);
        return { membership };
    });
    const removeMembership = run(async (req, res) => {
        const b = body(z.strictObject({ expected: memberReview }), req, res);
        if (!b)
            return;
        const organizationId = orgId(req);
        await service.remove(user(res), organizationId, uuidParam(req, "membershipId"), b.expected, requestId(res));
        accessChanged(organizationId);
        res.status(204).end();
    });
    const transferOwnership = run(async (req, res) => {
        const b = body(z.strictObject({
            membershipId: z.uuid(), password: z.string().max(256),
            expected: z.strictObject({ actorMembershipId: z.uuid(), actor: memberReview, target: memberReview }),
        }), req, res);
        if (!b)
            return;
        const organizationId = orgId(req);
        const userId = user(res);
        let allowed: boolean;
        try {
            allowed = await allowAuthAttempt(redis, ensureRedisReady, `transfer:account:${digestAttemptKey(userId)}`, 5);
        }
        catch {
            throw new DomainError(503, "AUTH_UNAVAILABLE", "Credential verification is temporarily unavailable.");
        }
        if (!allowed) {
            res.set("Retry-After", "60");
            throw new DomainError(429, "RATE_LIMITED", "Too many attempts.");
        }
        const membership = await service.transfer(userId, res.locals.auth.sessionId, organizationId, b.membershipId, b.expected, b.password, requestId(res));
        accessChanged(organizationId);
        return { membership };
    });
    const listInvitations = run(async (req, res) => {
        const organizationId = orgId(req);
        const p = page(req, ["invitation-directory:v1", organizationId]);
        const rows = await service.invitations(user(res), organizationId, p.after, p.limit);
        return { data: rows.slice(0, p.limit), nextCursor: rows.length > p.limit ? p.encode(rows[p.limit - 1].id) : null };
    });
    const createInvitation = run(async (req, res) => {
        const input = body(invitationCreation, req, res);
        if (!input)
            return;
        const organizationId = orgId(req);
        const actorId = user(res);
        const result = await service.invite(actorId, organizationId, input.email, input.role, requestId(res), async () => {
            await invitationLimit(res, `issue:account:${digestAttemptKey(actorId)}`, 20);
            await invitationLimit(res, `issue:tenant:${digestAttemptKey(organizationId)}`, 30);
        });
        const { token, ...response } = result;
        return { ...response, ...(config.NODE_ENV !== "production" && token ? { token } : {}),
            invitationOrigin: new URL(config.AUTH_TRUSTED_ORIGIN).origin };
    }, 201);
    const revokeInvitation = run(async (req, res) => ({ invitation: await service.revoke(user(res), orgId(req), uuidParam(req, "invitationId"), requestId(res)) }));
    const acceptInvitation = run(async (req, res) => {
        const actorId = user(res);
        await invitationLimit(res, `accept:account:${digestAttemptKey(actorId)}`, 20);
        const input = body(invitationAcceptance, req, res);
        if (!input)
            return;
        await invitationLimit(res, `accept:token:${digestAttemptKey(input.token)}`, 10);
        const membership = await service.accept(actorId, input.token, requestId(res));
        accessChanged(membership.organizationId);
        return { membership };
    });
    return { listOrganizations, createOrganization, onboarding, getOrganization, updateOrganization, listMemberships, updateMembership, removeMembership, transferOwnership, listInvitations, createInvitation, revokeInvitation, acceptInvitation };
}
