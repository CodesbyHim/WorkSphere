import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { isOrganizationRole } from "../authorization/policy.js";
import { createProjectService } from "../projects/service.js";

type Db = Prisma.TransactionClient;
export class DomainError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
const missing = () => new DomainError(404, "NOT_FOUND", "Resource not found.");
const denied = () => new DomainError(403, "FORBIDDEN", "Access denied.");
const conflict = (message = "Operation conflicts with current state.") => new DomainError(409, "CONFLICT", message);
const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const digest = (s: string) => createHash("sha256").update(s).digest();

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
      const org = await db.organization.findFirst({ where: { id, archivedAt: null, memberships: { some: { userId, removedAt: null } } },
        select: { id: true, name: true, slug: true, createdAt: true } }); if (!org) throw missing(); return org;
    },
    async update(userId: string, id: string, changes: { name?: string; slug?: string }, reqId: string) {
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id);
        const data = { ...(changes.name ? { name: changes.name.trim() } : {}), ...(changes.slug ? { slug: slugify(changes.slug) } : {}) };
        if (data.slug === "") throw new DomainError(400, "INVALID_BODY", "Organization slug is invalid.");
        const org = await tx.organization.update({ where: { id }, data, select: { id: true, name: true, slug: true, createdAt: true } });
        await audit(tx, id, a.id, userId, reqId, "organization.updated", "organization", id, data); return org;
      }).catch(e => { if ((e as { code?: string }).code === "P2002") throw conflict("Organization slug is already in use."); throw e; });
    },
    async memberships(userId: string, id: string, cursor?: string, limit = 50) {
      await actor(db, userId, id); return db.membership.findMany({ where: { organizationId: id, removedAt: null }, orderBy: { id: "asc" }, take: limit + 1,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}), select: { id: true, role: true, joinedAt: true, user: { select: { id: true, displayName: true, normalizedEmail: true } } } });
    },
    async changeRole(userId: string, id: string, memberId: string, role: string, reqId: string) {
      if (!isOrganizationRole(role)) throw new DomainError(400, "INVALID_BODY", "Role is invalid.");
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id); const target = await tx.membership.findFirst({ where: { id: memberId, organizationId: id, removedAt: null } }); if (!target) throw missing();
        if (role === "owner") throw conflict("Use ownership transfer to grant the owner role.");
        if (a.id === target.id) throw conflict("Use ownership transfer before changing your owner role.");
        const updated = await tx.membership.update({ where: { id: target.id }, data: { role } });
        await audit(tx, id, a.id, userId, reqId, "membership.role_changed", "membership", target.id, { from: target.role, to: role }); return updated;
      });
    },
    async remove(userId: string, id: string, memberId: string, reqId: string) {
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id); const target = await tx.membership.findFirst({ where: { id: memberId, organizationId: id, removedAt: null } }); if (!target) throw missing();
        if (target.role === "owner" && a.id === target.id && !await tx.membership.findFirst({
          where: { organizationId: id, id: { not: a.id }, role: "owner", removedAt: null, user: { disabledAt: null } },
          select: { id: true },
        })) throw conflict("The last active owner cannot be removed.");
        await projects.endGrantsForMembership(tx, id, target.id, a.id, reqId);
        const updated = await tx.membership.update({ where: { id: target.id }, data: { removedAt: new Date() } });
        await audit(tx, id, a.id, userId, reqId, "membership.removed", "membership", target.id, { role: target.role }); return updated;
      });
    },
    async transfer(userId: string, id: string, targetId: string, reqId: string) {
      return db.$transaction(async tx => { await lock(tx, id); const a = await actor(tx, userId, id); const target = await tx.membership.findFirst({ where: { id: targetId, organizationId: id, removedAt: null, user: { disabledAt: null } } }); if (!target) throw missing();
        if (target.id === a.id) throw conflict("Select another active member.");
        const updated = await tx.membership.update({ where: { id: target.id }, data: { role: "owner" } });
        await tx.membership.update({ where: { id: a.id }, data: { role: "manager" } });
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
