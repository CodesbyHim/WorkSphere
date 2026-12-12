import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { isOrganizationRole, type OrganizationRole } from "../authorization/policy.js";
import { PasswordVerificationBusyError, verifyPassword } from "../identity/password.js";
import { createProjectService } from "../projects/service.js";
import type { MemberReview } from "./membership-contract.js";

type Db = Prisma.TransactionClient;
export class DomainError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
const missing = () => new DomainError(404, "NOT_FOUND", "Resource not found.");
const denied = () => new DomainError(403, "FORBIDDEN", "Access denied.");
const conflict = (message = "Operation conflicts with current state.") => new DomainError(409, "CONFLICT", message);
const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const digest = (s: string) => createHash("sha256").update(s).digest();
const organizationFields = { id: true, name: true, slug: true, createdAt: true } as const;
const callerFields = { id: true, role: true, joinedAt: true } as const;
const credentialFailure = () => new DomainError(403, "CREDENTIAL_VERIFICATION_FAILED", "Could not verify your credentials.");
const reviewedConflict = () => new DomainError(409, "STALE_MEMBERSHIP", "Membership changed. Review its current details and confirm again.");

type TransferReview = { actorMembershipId: string; actor: MemberReview; target: MemberReview };
type MemberFilters = { cursor?: string; limit: number; search: string; role?: OrganizationRole };

export function createOrganizationService(db: Db) {
  const projects = createProjectService(db as PrismaClient);
  async function actor(tx: PrismaClient | Db, userId: string, organizationId: string, ownersOnly = true) {
    const org = await tx.organization.findFirst({ where: { id: organizationId, archivedAt: null }, select: { id: true } });
    if (!org) throw missing();
    const member = await tx.membership.findFirst({ where: { organizationId, userId, removedAt: null, user: { disabledAt: null } } });
    if (!member) throw missing();
    if (ownersOnly && member.role !== "owner") throw denied();
    return member;
  }
  async function lock(tx: Db, organizationId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE id = ${organizationId}::uuid AND archived_at IS NULL FOR UPDATE`;
    if (!rows.length) throw missing();
  }
  async function audit(tx: Db, orgId: string | null, memberId: string | null, userId: string, reqId: string, action: string, type: string, key: string | null, detail: object = {}) {
    await tx.auditEvent.create({ data: { organizationId: orgId, actorKind: memberId ? "member" : "user", actorMemberId: memberId,
      actorUserId: memberId ? null : userId, requestId: reqId, action, subjectType: type, subjectKey: key, detail } });
  }
  async function lockMemberAccounts(tx: Db, organizationId: string, actorId: string, targetId: string) {
    // Keep account availability and the verified password stable until commit.
    await tx.$queryRaw`SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id
      WHERE m.organization_id = ${organizationId}::uuid AND m.removed_at IS NULL
        AND m.id IN (${actorId}::uuid, ${targetId}::uuid) ORDER BY u.id FOR SHARE OF u`;
  }
  async function reviewedTarget(tx: Db, id: string, memberId: string, expected: MemberReview) {
    const target = await tx.membership.findFirst({
      where: { id: memberId, organizationId: id, removedAt: null },
      include: { user: { select: { disabledAt: true } } },
    });
    if (!target) throw missing();
    if (target.role !== expected.role || target.joinedAt.toISOString() !== expected.joinedAt ||
        (target.user.disabledAt === null) !== expected.enabled) throw reviewedConflict();
    return target;
  }
  async function revokeSponsorship(tx: Db, organizationId: string, inviterId: string, actorId: string, requestId: string) {
    const revoked = await tx.invitation.updateManyAndReturn({
      where: { organizationId, inviterId, state: "pending" },
      data: { state: "revoked", resolvedAt: new Date() },
      select: { id: true },
    });
    if (revoked.length) await tx.auditEvent.createMany({ data: revoked.map(({ id }) => ({
      organizationId, actorKind: "member", actorMemberId: actorId, requestId,
      action: "invitation.revoked", subjectType: "invitation", subjectKey: id, detail: { reason: "sponsor_authority_lost" },
    })) });
  }
  return {
    async create(userId: string, name: string, reqId: string) {
      const slug = slugify(name);
      if (!slug) throw new DomainError(400, "INVALID_BODY", "Organization name is invalid.");
      try { return await db.$transaction(async tx => {
        if (!await tx.user.findFirst({ where: { id: userId, disabledAt: null }, select: { id: true } })) throw missing();
        const org = await tx.organization.create({ data: { name: name.trim(), slug } });
        const member = await tx.membership.create({ data: { organizationId: org.id, userId, role: "owner" } });
        await audit(tx, org.id, member.id, userId, reqId, "organization.created", "organization", org.id, { name: org.name, slug });
        return org;
      }); } catch (e) { if ((e as { code?: string }).code === "P2002") throw conflict("Organization slug is already in use."); throw e; }
    },
    async list(userId: string, cursor?: string, limit = 50) {
      return db.organization.findMany({ where: { archivedAt: null, memberships: { some: { userId, removedAt: null, user: { disabledAt: null } } } },
        orderBy: { id: "asc" }, take: limit + 1, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: { id: true, name: true, slug: true, createdAt: true,
          memberships: { where: { userId, removedAt: null }, take: 1, select: { id: true, role: true } } } });
    },
    async get(userId: string, id: string) {
      const active = { userId, removedAt: null, user: { disabledAt: null } };
      const org = await db.organization.findFirst({
        where: { id, archivedAt: null, memberships: { some: active } },
        select: { ...organizationFields, memberships: { where: active, select: callerFields } },
      });
      const membership = org?.memberships[0];
      if (!org || !membership) throw missing();
      return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt, membership };
    },
    async update(userId: string, id: string, changes: { name?: string; slug?: string }, reqId: string) {
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id);
        const data = { ...(changes.name ? { name: changes.name.trim() } : {}), ...(changes.slug ? { slug: slugify(changes.slug) } : {}) };
        if (data.slug === "") throw new DomainError(400, "INVALID_BODY", "Organization slug is invalid.");
        const org = await tx.organization.update({ where: { id }, data, select: organizationFields });
        await audit(tx, id, a.id, userId, reqId, "organization.updated", "organization", id, data);
        return { ...org, membership: { id: a.id, role: a.role, joinedAt: a.joinedAt } };
      }).catch(e => { if ((e as { code?: string }).code === "P2002") throw conflict("Organization slug is already in use."); throw e; });
    },
    async memberships(userId: string, id: string, { cursor, limit, search, role }: MemberFilters) {
      await actor(db, userId, id);
      const contains = search.replace(/[\\%_]/g, "\\$&");
      const rows = await db.membership.findMany({
        where: {
          organizationId: id, removedAt: null, role, id: cursor ? { gt: cursor } : undefined,
          organization: { archivedAt: null, memberships: { some: { userId, role: "owner", removedAt: null, user: { disabledAt: null } } } },
          ...(contains ? { user: { OR: [
            { displayName: { contains, mode: "insensitive" } },
            { normalizedEmail: { contains, mode: "insensitive" } },
          ] } } : {}),
        },
        orderBy: { id: "asc" }, take: limit + 1,
        select: { ...callerFields, user: { select: { displayName: true, normalizedEmail: true, disabledAt: true } } },
      });
      return rows.map(({ user, ...membership }) => ({
        ...membership, enabled: user.disabledAt === null,
        user: { displayName: user.displayName, normalizedEmail: user.normalizedEmail },
      }));
    },
    async changeRole(userId: string, id: string, memberId: string, role: OrganizationRole, expected: MemberReview, reqId: string) {
      return db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id, memberId);
        const a = await actor(tx, userId, id);
        const target = await reviewedTarget(tx, id, memberId, expected);
        if (role === "owner") throw conflict("Use ownership transfer to grant the owner role.");
        if (a.id === target.id) throw conflict("Use ownership transfer before changing your owner role.");
        if (role === target.role) return { id: target.id, role: target.role, joinedAt: target.joinedAt };
        const updated = await tx.membership.update({ where: { id: target.id }, data: { role }, select: callerFields });
        if (target.role === "owner") await revokeSponsorship(tx, id, target.id, a.id, reqId);
        await audit(tx, id, a.id, userId, reqId, "membership.role_changed", "membership", target.id, { from: target.role, to: role }); return updated;
      });
    },
    async remove(userId: string, id: string, memberId: string, expected: MemberReview, reqId: string) {
      return db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id, memberId);
        const a = await actor(tx, userId, id);
        const target = await reviewedTarget(tx, id, memberId, expected);
        if (target.role === "owner" && a.id === target.id && !await tx.membership.findFirst({
          where: { organizationId: id, id: { not: a.id }, role: "owner", removedAt: null, user: { disabledAt: null } },
          select: { id: true },
        })) throw conflict("The last active owner cannot be removed.");
        await projects.endGrantsForMembership(tx, id, target.id, a.id, reqId);
        await tx.membership.update({ where: { id: target.id }, data: { removedAt: new Date() } });
        if (target.role === "owner") await revokeSponsorship(tx, id, target.id, a.id, reqId);
        await audit(tx, id, a.id, userId, reqId, "membership.removed", "membership", target.id, { role: target.role });
      });
    },
    async transfer(userId: string, sessionId: string, id: string, targetId: string, expected: TransferReview, password: string, reqId: string) {
      await actor(db, userId, id);
      const credential = await db.user.findUnique({ where: { id: userId }, select: { passwordHash: true, disabledAt: true } });
      try {
        if (!credential || credential.disabledAt || !await verifyPassword(credential.passwordHash, password)) throw credentialFailure();
      } catch (error) {
        if (error instanceof PasswordVerificationBusyError) {
          throw new DomainError(503, "AUTH_UNAVAILABLE", "Credential verification is temporarily unavailable.");
        }
        throw error;
      }
      return db.$transaction(async tx => {
        await lock(tx, id);
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_sessions WHERE id = ${sessionId}::uuid
          AND user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`;
        if (!rows.length) throw credentialFailure();
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id, targetId);
        const a = await actor(tx, userId, id);
        if (a.id !== expected.actorMembershipId) throw reviewedConflict();
        await reviewedTarget(tx, id, a.id, expected.actor);
        const target = await reviewedTarget(tx, id, targetId, expected.target);
        if (target.id === a.id) throw conflict("Select another active member.");
        if (target.user.disabledAt) throw missing();
        const current = await tx.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
        if (current?.passwordHash !== credential.passwordHash) throw credentialFailure();
        const updated = await tx.membership.update({ where: { id: target.id }, data: { role: "owner" }, select: callerFields });
        await tx.membership.update({ where: { id: a.id }, data: { role: "manager" } });
        await revokeSponsorship(tx, id, a.id, a.id, reqId);
        await audit(tx, id, a.id, userId, reqId, "organization.ownership_transferred", "membership", target.id, { previousOwner: a.id }); return updated;
      });
    },
    async invitations(userId: string, id: string, cursor?: string, limit = 50) {
      await actor(db, userId, id); return db.invitation.findMany({ where: { organizationId: id }, orderBy: { id: "asc" }, take: limit + 1,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}), select: { id: true, normalizedEmail: true, offeredRole: true, state: true, createdAt: true, expiresAt: true, resolvedAt: true } });
    },
    async invite(userId: string, id: string, email: string, role: string, reqId: string) {
      if (!isOrganizationRole(role) || role === "owner") throw new DomainError(400, "INVALID_BODY", "Invitation role is invalid.");
      const normalizedEmail = email.trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) throw new DomainError(400, "INVALID_BODY", "Email is invalid.");
      const token = randomBytes(32).toString("base64url");
      const result = await db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id);
        const existing = await tx.invitation.findFirst({ where: { organizationId: id, normalizedEmail, state: "pending" } });
        if (existing && existing.expiresAt > new Date()) throw conflict("A pending invitation already exists.");
        if (existing) await tx.invitation.update({ where: { id: existing.id }, data: { state: "expired", resolvedAt: new Date() } });
        const row = await tx.invitation.create({ data: { organizationId: id, normalizedEmail, offeredRole: role, inviterId: a.id, tokenDigest: digest(token), expiresAt: new Date(Date.now() + 7 * 86400000) },
          select: { id: true, normalizedEmail: true, offeredRole: true, state: true, createdAt: true, expiresAt: true } });
        await audit(tx, id, a.id, userId, reqId, "invitation.created", "invitation", row.id, { email: normalizedEmail, role }); return row;
      }); return { invitation: result, token };
    },
    async revoke(userId: string, id: string, inviteId: string, reqId: string) {
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id); const row = await tx.invitation.findFirst({ where: { id: inviteId, organizationId: id } }); if (!row) throw missing();
        if (row.state !== "pending") throw conflict(); const out = await tx.invitation.update({ where: { id: row.id }, data: { state: "revoked", resolvedAt: new Date() }, select: { id: true, state: true } });
        await audit(tx, id, a.id, userId, reqId, "invitation.revoked", "invitation", row.id); return out;
      });
    },
    async accept(userId: string, inviteToken: string, reqId: string) {
      return db.$transaction(async tx => {
        const row = await tx.invitation.findUnique({ where: { tokenDigest: digest(inviteToken) } }); if (!row) throw missing(); await lock(tx, row.organizationId);
        const user = await tx.user.findFirst({ where: { id: userId, disabledAt: null }, select: { normalizedEmail: true } }); if (!user) throw missing();
        const locked = await tx.invitation.findUnique({ where: { id: row.id } }); if (!locked || locked.state !== "pending" || locked.expiresAt <= new Date()) throw conflict("Invitation is expired or already used.");
        if (user.normalizedEmail !== locked.normalizedEmail) throw missing();
        const sponsor = await tx.membership.findFirst({ where: {
          organizationId: row.organizationId, id: locked.inviterId, role: "owner", removedAt: null, user: { disabledAt: null },
        }, select: { id: true } });
        if (!sponsor) throw conflict("Invitation is no longer available.");
        const prior = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: row.organizationId, userId } } });
        if (prior?.removedAt === null) throw conflict("You are already an active member.");
        const member = prior ? await tx.membership.update({ where: { id: prior.id }, data: { role: locked.offeredRole, removedAt: null, joinedAt: new Date() } })
          : await tx.membership.create({ data: { organizationId: row.organizationId, userId, role: locked.offeredRole } });
        await tx.invitation.update({ where: { id: row.id }, data: { state: "accepted", acceptedMemberId: member.id, resolvedAt: new Date() } });
        await audit(tx, row.organizationId, member.id, userId, reqId, "invitation.accepted", "invitation", row.id, { role: locked.offeredRole }); return { organizationId: row.organizationId, membershipId: member.id, role: member.role };
      });
    },
  };
}
