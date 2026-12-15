import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { OrganizationRole } from "../authorization/policy.js";
import { lockMemberAccounts } from "../authorization/organization.js";
import { hashPassword, PasswordVerificationBusyError, verifyPassword } from "../identity/password.js";
import { normalizeEmail } from "../identity/email.js";
import { opaqueToken, tokenDigest } from "../identity/tokens.js";
import { createProjectService } from "../projects/service.js";
import type { MemberReview } from "./membership-contract.js";
import { isInvitableRole } from "./invitation-contract.js";
import { randomUUID } from "node:crypto";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { encryptInvitationToken } from "../email/secrets.js";

type Db = Prisma.TransactionClient;
export class DomainError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
const missing = () => new DomainError(404, "NOT_FOUND", "Resource not found.");
const denied = () => new DomainError(403, "FORBIDDEN", "Access denied.");
const conflict = (message = "Operation conflicts with current state.") => new DomainError(409, "CONFLICT", message);
const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const organizationFields = { id: true, name: true, slug: true, createdAt: true } as const;
const callerFields = { id: true, role: true, joinedAt: true } as const;
const invitationLifetimeMs = 24 * 60 * 60 * 1000;
const invitationFields = {
  id: true, organizationId: true, normalizedEmail: true, offeredRole: true, state: true,
  createdAt: true, expiresAt: true, resolvedAt: true, verificationMode: true,
  inviter: { select: { id: true, role: true, removedAt: true, user: { select: { displayName: true, disabledAt: true } } } },
} satisfies Prisma.InvitationSelect;
const invitationDirectoryFields = {
  ...invitationFields,
  emailDeliveries: { select: { state: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
} satisfies Prisma.InvitationSelect;
type Invitation = Prisma.InvitationGetPayload<{ select: typeof invitationFields }>;

function emailDeliveryStatus(state?: string) {
  if (!state) return null;
  if (state === "pending" || state === "sending") return "queued";
  if (state === "unknown") return "uncertain";
  return state;
}

function invitationState(row: Invitation, now: Date) {
  if (row.state !== "pending") return row.state;
  if (row.expiresAt <= now) return "expired";
  return row.inviter.role === "owner" && !row.inviter.removedAt && !row.inviter.user.disabledAt &&
    isInvitableRole(row.offeredRole) ? "pending" : "revoked";
}

function invitationView(row: Invitation, now: Date) {
  return {
    id: row.id, normalizedEmail: row.normalizedEmail, offeredRole: row.offeredRole,
    createdAt: row.createdAt, expiresAt: row.expiresAt, resolvedAt: row.resolvedAt,
    state: invitationState(row, now),
    sponsor: { membershipId: row.inviter.id, displayName: row.inviter.user.displayName },
  };
}

const unavailableInvitation = () => conflict("Invitation is no longer available.");
const provisioningUnavailable = () =>
  new DomainError(409, "INVITATION_UNAVAILABLE", "Could not set up an account with this invitation.");
const credentialFailure = () => new DomainError(403, "CREDENTIAL_VERIFICATION_FAILED", "Could not verify your credentials.");
const reviewedConflict = () => new DomainError(409, "STALE_MEMBERSHIP", "Membership changed. Review its current details and confirm again.");

type TransferReview = { actorMembershipId: string; actor: MemberReview; target: MemberReview };
type MemberFilters = { cursor?: string; limit: number; search: string; role?: OrganizationRole };

export function createOrganizationService(db: Db, integrations?: IntegrationEnvironment) {
  const emailInvitations = integrations?.INVITATION_VERIFICATION_MODE === "email";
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
    await tx.invitationDeliverySecret.deleteMany({ where: { organizationId, invitationId: { in: revoked.map(row => row.id) } } });
  }
  async function databaseTime(tx: Db) {
    const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    return row.now;
  }
  async function lockInvitationAccounts(tx: Db, sponsorId: string, recipientId?: string) {
    // The organization lock stabilizes membership. Share-lock account rows to stabilize
    // canonical email and disabled status, in the same order as membership administration.
    await tx.$queryRaw`SELECT u.id FROM users u
      WHERE u.id = ${recipientId ?? null}::uuid OR u.id = (SELECT user_id FROM memberships WHERE id = ${sponsorId}::uuid)
      ORDER BY u.id FOR SHARE`;
  }
  async function lockInvitation(tx: Db, offer: Invitation, recipientId?: string) {
    await lock(tx, offer.organizationId);
    await lockInvitationAccounts(tx, offer.inviter.id, recipientId);
    await tx.$queryRaw`SELECT id FROM invitations
      WHERE id = ${offer.id}::uuid AND organization_id = ${offer.organizationId}::uuid FOR UPDATE`;
    return tx.invitation.findUnique({ where: { id: offer.id }, select: invitationFields });
  }
  async function redeem(tx: Db, offer: Invitation, userId: string, reqId: string) {
    const { organizationId, offeredRole } = offer;
    const prior = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } });
    if (prior?.removedAt === null) throw conflict("You are already an active member.");
    const member = prior
      ? await tx.membership.update({ where: { id: prior.id }, data: { role: offeredRole, removedAt: null, joinedAt: await databaseTime(tx) } })
      : await tx.membership.create({ data: { organizationId, userId, role: offeredRole } });
    // A write may wait on another transaction. Check expiry again at consumption.
    const consumed = await tx.$executeRaw`
      WITH instant AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS observed_at)
      UPDATE invitations
      SET state = 'accepted', accepted_member_id = ${member.id}::uuid, resolved_at = instant.observed_at
      FROM instant
      WHERE invitations.id = ${offer.id}::uuid AND organization_id = ${organizationId}::uuid
        AND state = 'pending' AND expires_at > instant.observed_at`;
    if (!consumed) throw unavailableInvitation();
    await tx.invitationDeliverySecret.deleteMany({ where: { organizationId, invitationId: offer.id } });
    await audit(tx, organizationId, member.id, userId, reqId, "invitation.accepted", "invitation", offer.id, {
      role: offeredRole, restored: Boolean(prior),
    });
    return { organizationId, membershipId: member.id, role: member.role };
  }
  return {
    async create(userId: string, name: string, reqId: string) {
      const slug = slugify(name);
      if (!slug) throw new DomainError(400, "INVALID_BODY", "Organization name is invalid.");
      try { return await db.$transaction(async tx => {
        const enabled = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users
          WHERE id = ${userId}::uuid AND disabled_at IS NULL FOR SHARE`;
        if (!enabled.length) throw missing();
        const org = await tx.organization.create({ data: { name: name.trim(), slug } });
        const member = await tx.membership.create({ data: { organizationId: org.id, userId, role: "owner" } });
        await audit(tx, org.id, member.id, userId, reqId, "organization.created", "organization", org.id, { name: org.name, slug });
        return org;
      }); } catch (e) { if ((e as { code?: string }).code === "P2002") throw conflict("Organization slug is already in use."); throw e; }
    },
    async list(userId: string, cursor?: string, limit = 50) {
      return db.organization.findMany({ where: { archivedAt: null, id: cursor ? { gt: cursor } : undefined,
        memberships: { some: { userId, removedAt: null, user: { disabledAt: null } } } },
        orderBy: { id: "asc" }, take: limit + 1,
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
      return db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id);
        const a = await actor(tx, userId, id);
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
        await lockMemberAccounts(tx, id, initial.id, memberId, initial.id === memberId);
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
      await actor(db, userId, id);
      const rows = await db.invitation.findMany({
        where: { organizationId: id, id: cursor ? { gt: cursor } : undefined,
          organization: { archivedAt: null, memberships: { some: { userId, role: "owner", removedAt: null, user: { disabledAt: null } } } } },
        orderBy: { id: "asc" }, take: limit + 1, select: invitationDirectoryFields,
      });
      const now = await databaseTime(db);
      return rows.map(row => ({ ...invitationView(row, now),
        emailDeliveryStatus: emailDeliveryStatus(row.emailDeliveries[0]?.state) }));
    },
    async invite(userId: string, id: string, email: string, role: string, reqId: string, checkLimit?: () => Promise<void>) {
      if (!isInvitableRole(role)) throw new DomainError(400, "INVALID_BODY", "Invitation role is invalid.");
      const normalizedEmail = normalizeEmail(email);
      if (normalizedEmail.length > 320 || !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(normalizedEmail)) {
        throw new DomainError(400, "INVALID_BODY", "Email is invalid.");
      }
      await actor(db, userId, id);
      await checkLimit?.();
      if (emailInvitations && integrations?.EMAIL_PROVIDER === "disabled") throw new DomainError(503, "EMAIL_UNAVAILABLE", "Invitation delivery is unavailable.");
      const token = opaqueToken();
      const invitation = await db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        const key = { organizationId: id, normalizedEmail, state: "pending" };
        const existing = await tx.invitation.findFirst({ where: key, select: invitationFields });
        await lockInvitationAccounts(tx, existing?.inviter.id ?? initial.id, userId);
        const sponsor = await actor(tx, userId, id);
        if (await tx.membership.findFirst({
          where: { organizationId: id, removedAt: null, user: { normalizedEmail } }, select: { id: true },
        })) throw conflict("The recipient already has an active membership.");
        const now = await databaseTime(tx);
        const previous = existing && await tx.invitation.findFirst({ where: key, select: invitationFields });
        if (previous) {
          const state = invitationState(previous, now);
          if (state === "pending") throw conflict("A pending invitation already exists.");
          await tx.invitation.update({ where: { id: previous.id }, data: { state, resolvedAt: now } });
          await tx.invitationDeliverySecret.deleteMany({ where: { organizationId: id, invitationId: previous.id } });
          if (state === "revoked") await audit(tx, id, sponsor.id, userId, reqId, "invitation.revoked", "invitation",
            previous.id, { reason: "offer_unavailable" });
        }
        const row = await tx.invitation.create({
          data: { organizationId: id, normalizedEmail, offeredRole: role, inviterId: sponsor.id,
            tokenDigest: tokenDigest(token), verificationMode: emailInvitations ? "email" : "legacy",
            createdAt: now, expiresAt: new Date(now.getTime() + invitationLifetimeMs) },
          select: invitationFields,
        });
        await audit(tx, id, sponsor.id, userId, reqId, "invitation.created", "invitation", row.id, { role });
        if (emailInvitations && integrations) {
          const deliveryId = randomUUID();
          await tx.emailDelivery.create({ data: { id: deliveryId, organizationId: id, invitationId: row.id,
            provider: integrations.EMAIL_PROVIDER, idempotencyKey: `invitation-${deliveryId}`, createdAt: now } });
          await tx.invitationDeliverySecret.create({ data: {
            organizationId: id, invitationId: row.id, deliveryId, createdAt: now, expiresAt: row.expiresAt,
            ...encryptInvitationToken(integrations, { organizationId: id, invitationId: row.id, deliveryId }, token),
          } });
          await tx.outboxEvent.create({ data: { organizationId: id, emailDeliveryId: deliveryId,
            kind: "email.delivery_requested", payloadVersion: 1, payload: { deliveryId } } });
        }
        return invitationView(row, now);
      });
      return { invitation, ...(emailInvitations || integrations?.NODE_ENV === "production" ? {} : { token }) };
    },
    async revoke(userId: string, id: string, inviteId: string, reqId: string) {
      return db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id, initial.id);
        const sponsor = await actor(tx, userId, id);
        const row = await tx.invitation.findFirst({ where: { id: inviteId, organizationId: id }, select: invitationFields });
        if (!row) throw missing();
        const now = await databaseTime(tx);
        if (row.state !== "pending" || row.expiresAt <= now) throw unavailableInvitation();
        const out = await tx.invitation.update({ where: { id: row.id }, data: { state: "revoked", resolvedAt: now }, select: { id: true, state: true } });
        await tx.invitationDeliverySecret.deleteMany({ where: { organizationId: id, invitationId: row.id } });
        await audit(tx, id, sponsor.id, userId, reqId, "invitation.revoked", "invitation", row.id);
        return out;
      });
    },
    async accept(userId: string, inviteToken: string, reqId: string) {
      const offer = await db.invitation.findUnique({ where: { tokenDigest: tokenDigest(inviteToken) }, select: invitationFields });
      if (!offer) throw missing();
      return db.$transaction(async tx => {
        const locked = await lockInvitation(tx, offer, userId);
        const user = await tx.user.findFirst({ where: { id: userId, disabledAt: null }, select: { normalizedEmail: true } });
        if (!locked || !user || user.normalizedEmail !== locked.normalizedEmail) throw missing();
        if (invitationState(locked, await databaseTime(tx)) !== "pending") throw unavailableInvitation();
        return redeem(tx, locked, userId, reqId);
      });
    },
    async provision(input: { token: string; displayName: string; password: string }, reqId: string,
      checkHashLimit: (email: string) => Promise<void>, allowLegacy = false) {
      const eligible = (row: Invitation) => row.verificationMode === "email" ||
        (allowLegacy && integrations?.NODE_ENV !== "production");
      const offer = await db.invitation.findUnique({ where: { tokenDigest: tokenDigest(input.token) }, select: invitationFields });
      if (!offer || !eligible(offer) || invitationState(offer, await databaseTime(db)) !== "pending") throw provisioningUnavailable();
      await checkHashLimit(offer.normalizedEmail);
      let passwordHash: string;
      try { passwordHash = await hashPassword(input.password); }
      catch (error) {
        if (error instanceof PasswordVerificationBusyError) {
          throw new DomainError(503, "AUTH_UNAVAILABLE", "Account setup is temporarily unavailable.");
        }
        throw error;
      }
      try {
        return await db.$transaction(async tx => {
          const locked = await lockInvitation(tx, offer);
          if (!locked || !eligible(locked) || invitationState(locked, await databaseTime(tx)) !== "pending") throw provisioningUnavailable();
          // PostgreSQL resolves concurrent inserts across organizations. Existing accounts,
          // including disabled accounts, are never updated by this insert.
          const [user] = await tx.user.createManyAndReturn({
            data: [{ normalizedEmail: locked.normalizedEmail, displayName: input.displayName, passwordHash }],
            select: { id: true }, skipDuplicates: true,
          });
          if (!user) throw provisioningUnavailable();
          const membership = await redeem(tx, locked, user.id, reqId);
          await audit(tx, null, null, user.id, reqId, "user.created", "user", user.id,
            { method: locked.verificationMode === "email" ? "email_invitation" : "manual_invitation" });
          return membership;
        });
      } catch (error) {
        if (error instanceof DomainError && [404, 409].includes(error.status)) throw provisioningUnavailable();
        throw error;
      }
    },
  };
}
