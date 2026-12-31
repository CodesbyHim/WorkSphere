import { permitsEmailDelivery } from "../email/recipient-policy.js";
import {
  organizationOnboarding, callerFields, consumePendingInvitation, findActiveMemberByEmail, findActiveOrganization, findInvitationByDigest,
  findMemberForReview, findOrganizationActor, findOrganizationMembership, findOtherEnabledOwner, findPendingInvitation,
  findScopedInvitation, insertInvitation, insertOrganization, insertOrganizationMember, invitationDatabaseTime,
  invitationFields, lockActiveOrganization, lockInvitationAccounts, lockInvitationRow, markMemberRemoved,
  organizationDirectory, organizationFields, organizationWithMembership, readLockedInvitation, restoreOrganizationMember,
  retireInvitation, revokeInvitation, revokeSponsorInvitations, updateFormerOwnerRole, updateMemberRole,
  type Invitation,
} from "./repository.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { OrganizationRole } from "../authorization/policy.js";
import { insertAuditEvent, insertAuditEvents } from "../audit/repository.js";
import { lockMemberAccounts } from "../authorization/organization.js";
import { hashPassword, PasswordVerificationBusyError, verifyPassword } from "../identity/password.js";
import { normalizeEmail } from "../identity/email.js";
import {
  findEnabledAccountEmail, findTransferCredential, insertInvitedAccount, lockActiveAccountSession,
} from "../identity/identity.repository.js";
import { lockIdentityAccount } from "../identity/challenge.repository.js";
import { opaqueToken, tokenDigest } from "../identity/tokens.js";
import { createProjectService } from "../projects/service.js";
import type { MemberReview } from "./membership-contract.js";
import { isInvitableRole } from "./invitation-contract.js";
import { createHash, randomUUID } from "node:crypto";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { encryptInvitationToken } from "../email/secrets.js";
import {
  deleteInvitationDeliverySecret, deleteRevokedInvitationSecrets, insertInvitationDelivery, insertInvitationDeliverySecret,
} from "../email/invitation-repository.js";
import { insertOutboxEvent } from "../outbox/write-repository.js";

type Db = Prisma.TransactionClient;
export class DomainError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
const missing = () => new DomainError(404, "NOT_FOUND", "Resource not found.");
const denied = () => new DomainError(403, "FORBIDDEN", "Access denied.");
const conflict = (message = "Operation conflicts with current state.") => new DomainError(409, "CONFLICT", message);
const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");


const invitationLifetimeMs = 24 * 60 * 60 * 1000;
const invitationDirectoryFields = {
  ...invitationFields,
  emailDeliveries: { select: { state: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
} satisfies Prisma.InvitationSelect;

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

export function createOrganizationService(db: PrismaClient, integrations?: IntegrationEnvironment) {
  const emailInvitations = integrations?.INVITATION_VERIFICATION_MODE === "email";
  const projects = createProjectService(db);
  async function actor(tx: PrismaClient | Db, userId: string, organizationId: string, ownersOnly = true) {
    const org = await findActiveOrganization(tx, organizationId);
    if (!org) throw missing();
    const member = await findOrganizationActor(tx, organizationId, userId);
    if (!member) throw missing();
    if (ownersOnly && member.role !== "owner") throw denied();
    return member;
  }
  async function lock(tx: Db, organizationId: string) {
    if (!await lockActiveOrganization(tx, organizationId)) throw missing();
  }
  async function audit(tx: Db, orgId: string | null, memberId: string | null, userId: string, reqId: string, action: string, type: string, key: string | null, detail: object = {}) {
    await insertAuditEvent(tx, { organizationId: orgId, actorKind: memberId ? "member" : "user", actorMemberId: memberId,
      actorUserId: memberId ? null : userId, requestId: reqId, action, subjectType: type, subjectKey: key, detail });
  }
  async function reviewedTarget(tx: Db, id: string, memberId: string, expected: MemberReview) {
    const target = await findMemberForReview(tx, id, memberId);
    if (!target) throw missing();
    if (target.role !== expected.role || target.joinedAt.toISOString() !== expected.joinedAt ||
        (target.user.disabledAt === null) !== expected.enabled) throw reviewedConflict();
    return target;
  }
  async function revokeSponsorship(tx: Db, organizationId: string, inviterId: string, actorId: string, requestId: string) {
    const revoked = await revokeSponsorInvitations(tx, organizationId, inviterId, new Date());
    if (revoked.length) await insertAuditEvents(tx, revoked.map(({ id }) => ({
      organizationId, actorKind: "member", actorMemberId: actorId, requestId,
      action: "invitation.revoked", subjectType: "invitation", subjectKey: id, detail: { reason: "sponsor_authority_lost" },
    })));
    await deleteRevokedInvitationSecrets(tx, organizationId, revoked.map(row => row.id));
  }
  async function lockInvitation(tx: Db, offer: Invitation, recipientId?: string) {
    await lock(tx, offer.organizationId);
    // Share-lock the accounts in user ID order before locking and rereading the invitation.
    await lockInvitationAccounts(tx, offer.inviter.id, recipientId);
    await lockInvitationRow(tx, offer.organizationId, offer.id);
    return readLockedInvitation(tx, offer.id);
  }
  async function redeem(tx: Db, offer: Invitation, userId: string, reqId: string) {
    const { organizationId, offeredRole } = offer;
    const prior = await findOrganizationMembership(tx, organizationId, userId);
    if (prior?.removedAt === null) throw conflict("You are already an active member.");
    const member = prior
      ? await restoreOrganizationMember(tx, prior.id, offeredRole, await invitationDatabaseTime(tx))
      : await insertOrganizationMember(tx, organizationId, userId, offeredRole);
    // A write may wait on another transaction. Check expiry again at consumption.
    const consumed = await consumePendingInvitation(tx, organizationId, offer.id, member.id);
    if (!consumed) throw unavailableInvitation();
    await deleteInvitationDeliverySecret(tx, organizationId, offer.id);
    await audit(tx, organizationId, member.id, userId, reqId, "invitation.accepted", "invitation", offer.id, {
      role: offeredRole, restored: Boolean(prior),
    });
    return { organizationId, membershipId: member.id, role: member.role };
  }
  async function createOrganization(userId: string, input: { name: string; slug?: string; firstOrganization?: boolean },
    reqId: string, key?: string, sessionId?: string) {
    const name = input.name.trim();
    const slug = slugify(input.slug ?? name);
    if (!slug) throw new DomainError(400, "INVALID_BODY", "Organization workspace identifier is invalid.");
    if (input.firstOrganization && !key) throw new DomainError(400, "INVALID_BODY", "First organization creation requires an idempotency key.");
    const operationId = key ?? randomUUID();
    const fingerprint = createHash("sha256").update(JSON.stringify([name, slug, Boolean(input.firstOrganization)])).digest();
    try {
      return await db.$transaction(async tx => {
        const account = await lockIdentityAccount(tx, userId);
        if (!account || account.disabledAt || (sessionId && !await lockActiveAccountSession(tx, sessionId, userId))) throw missing();
        if (account.identityOrigin === "public_registration" && !account.emailVerifiedAt) throw denied();
        const membership = { userId, removedAt: null };
        if (key) {
          const receipt = await tx.organizationCreateReceipt.findUnique({ where: { creatorId_operationId: { creatorId: userId, operationId } } });
          if (receipt) {
            if (!fingerprint.equals(receipt.fingerprint)) throw new DomainError(409, "IDEMPOTENCY_CONFLICT", "This key was used for another organization request.");
            const organization = await tx.organization.findFirst({
              where: { id: receipt.organizationId, archivedAt: null, memberships: { some: membership } },
            });
            if (!organization) throw missing();
            return { organization, replayed: true };
          }
        }
        if (input.firstOrganization && await tx.membership.findFirst({ where: { ...membership, organization: { archivedAt: null } }, select: { id: true } })) {
          throw new DomainError(409, "FIRST_ORGANIZATION_EXISTS", "You already belong to an active organization. Open your workspace to continue.");
        }
        const now = await invitationDatabaseTime(tx);
        const today = new Date(now.getTime() - 86_400_000);
        const month = new Date(now.getTime() - 30 * 86_400_000);
        const recent = await tx.organizationCreateReceipt.findMany({
          where: { creatorId: userId, createdAt: { gt: month } }, select: { createdAt: true }, take: 10,
        });
        if (recent.length >= 10 || recent.filter(row => row.createdAt > today).length >= 3) {
          throw new DomainError(429, "ORGANIZATION_CREATE_QUOTA", "Organization creation limit reached. Try again later.");
        }
        const organization = await insertOrganization(tx, name, slug);
        const owner = await insertOrganizationMember(tx, organization.id, userId, "owner");
        await audit(tx, organization.id, owner.id, userId, reqId, "organization.created", "organization", organization.id, { name, slug });
        await tx.organizationCreateReceipt.create({ data: { creatorId: userId, operationId, fingerprint, organizationId: organization.id, createdAt: now } });
        return { organization, replayed: false };
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") throw conflict("Organization slug is already in use. Choose a different workspace identifier.");
      throw error;
    }
  }
  return {
    async create(userId: string, name: string, reqId: string) {
      return (await createOrganization(userId, { name }, reqId)).organization;
    },
    createOrganization,
    async onboarding(userId: string, id: string) {
      return db.$transaction(async tx => {
        const owner = await actor(tx, userId, id);
        return organizationOnboarding(tx, id, owner.id);
      }, { isolationLevel: "RepeatableRead" });
    },
    async list(userId: string, cursor?: string, limit = 50) {
      return organizationDirectory(db, cursor, userId, limit);
    },
    async get(userId: string, id: string) {
      const active = { userId, removedAt: null, user: { disabledAt: null } };
      const org = await organizationWithMembership(db, id, active);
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
        const updated = await updateMemberRole(tx, target.id, role);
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
        if (target.role === "owner" && a.id === target.id && !await findOtherEnabledOwner(tx, id, a.id)) {
          throw conflict("The last active owner cannot be removed.");
        }
        await projects.endGrantsForMembership(tx, id, target.id, a.id, reqId);
        await markMemberRemoved(tx, target.id, new Date());
        if (target.role === "owner") await revokeSponsorship(tx, id, target.id, a.id, reqId);
        await audit(tx, id, a.id, userId, reqId, "membership.removed", "membership", target.id, { role: target.role });
      });
    },
    async transfer(userId: string, sessionId: string, id: string, targetId: string, expected: TransferReview, password: string, reqId: string) {
      await actor(db, userId, id);
      const credential = await findTransferCredential(db, userId);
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
        const initial = await actor(tx, userId, id);
        await lockMemberAccounts(tx, id, initial.id, targetId);
        if (!await lockActiveAccountSession(tx, sessionId, userId)) throw credentialFailure();
        const a = await actor(tx, userId, id);
        if (a.id !== expected.actorMembershipId) throw reviewedConflict();
        await reviewedTarget(tx, id, a.id, expected.actor);
        const target = await reviewedTarget(tx, id, targetId, expected.target);
        if (target.id === a.id) throw conflict("Select another active member.");
        if (target.user.disabledAt) throw missing();
        const current = await findTransferCredential(tx, userId);
        if (!current || current.credentialVersion !== credential.credentialVersion || current.passwordHash !== credential.passwordHash) {
          throw credentialFailure();
        }
        const updated = await updateMemberRole(tx, target.id, "owner");
        await updateFormerOwnerRole(tx, a.id, "manager");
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
      const now = await invitationDatabaseTime(db);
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
      if (emailInvitations && integrations && (integrations.EMAIL_PROVIDER === "disabled" ||
        !permitsEmailDelivery(integrations, normalizedEmail))) {
        throw new DomainError(503, "EMAIL_UNAVAILABLE", "Invitation delivery is unavailable for this recipient.");
      }
      const token = opaqueToken();
      const invitation = await db.$transaction(async tx => {
        await lock(tx, id);
        const initial = await actor(tx, userId, id);
        const existing = await findPendingInvitation(tx, id, normalizedEmail);
        await lockInvitationAccounts(tx, existing?.inviter.id ?? initial.id, userId);
        const sponsor = await actor(tx, userId, id);
        if (await findActiveMemberByEmail(tx, id, normalizedEmail)) throw conflict("The recipient already has an active membership.");
        const now = await invitationDatabaseTime(tx);
        const previous = existing && await findPendingInvitation(tx, id, normalizedEmail);
        if (previous) {
          const state = invitationState(previous, now);
          if (state === "pending") throw conflict("A pending invitation already exists.");
          await retireInvitation(tx, previous.id, state, now);
          await deleteInvitationDeliverySecret(tx, id, previous.id);
          if (state === "revoked") await audit(tx, id, sponsor.id, userId, reqId, "invitation.revoked", "invitation",
            previous.id, { reason: "offer_unavailable" });
        }
        const row = await insertInvitation(tx, {
          organizationId: id, normalizedEmail, offeredRole: role, inviterId: sponsor.id,
          tokenDigest: tokenDigest(token), verificationMode: emailInvitations ? "email" : "legacy",
          createdAt: now, expiresAt: new Date(now.getTime() + invitationLifetimeMs),
        });
        const trusted = emailInvitations && integrations?.TRUST_INVITATION_MAILBOX_PROOF &&
          integrations.NODE_ENV === "production" && integrations.EMAIL_PROVIDER === "resend";
        await audit(tx, id, sponsor.id, userId, reqId, "invitation.created", "invitation", row.id,
          { role, ...(trusted ? { mailboxProofEligible: true } : {}) });
        if (emailInvitations && integrations) {
          const deliveryId = randomUUID();
          await insertInvitationDelivery(tx, { id: deliveryId, organizationId: id, invitationId: row.id,
            provider: integrations.EMAIL_PROVIDER, idempotencyKey: `invitation-${deliveryId}`, createdAt: now });
          await insertInvitationDeliverySecret(tx, {
            organizationId: id, invitationId: row.id, deliveryId, createdAt: now, expiresAt: row.expiresAt,
            ...encryptInvitationToken(integrations, { organizationId: id, invitationId: row.id, deliveryId }, token),
          });
          await insertOutboxEvent(tx, { organizationId: id, emailDeliveryId: deliveryId,
            kind: "email.delivery_requested", payloadVersion: 1, payload: { deliveryId } });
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
        const row = await findScopedInvitation(tx, id, inviteId);
        if (!row) throw missing();
        const now = await invitationDatabaseTime(tx);
        if (row.state !== "pending" || row.expiresAt <= now) throw unavailableInvitation();
        const out = await revokeInvitation(tx, row.id, now);
        await deleteInvitationDeliverySecret(tx, id, row.id);
        await audit(tx, id, sponsor.id, userId, reqId, "invitation.revoked", "invitation", row.id);
        return out;
      });
    },
    async accept(userId: string, inviteToken: string, reqId: string) {
      const offer = await findInvitationByDigest(db, tokenDigest(inviteToken));
      if (!offer) throw missing();
      return db.$transaction(async tx => {
        const locked = await lockInvitation(tx, offer, userId);
        const user = await findEnabledAccountEmail(tx, userId);
        if (!locked || !user || user.normalizedEmail !== locked.normalizedEmail) throw missing();
        if (invitationState(locked, await invitationDatabaseTime(tx)) !== "pending") throw unavailableInvitation();
        return redeem(tx, locked, userId, reqId);
      });
    },
    async provision(input: { token: string; displayName: string; password: string }, reqId: string,
      checkHashLimit: (email: string) => Promise<void>, allowLegacy = false) {
      const eligible = (row: Invitation) => row.verificationMode === "email" ||
        (allowLegacy && integrations?.NODE_ENV !== "production");
      const offer = await findInvitationByDigest(db, tokenDigest(input.token));
      if (!offer || !eligible(offer) || invitationState(offer, await invitationDatabaseTime(db)) !== "pending") throw provisioningUnavailable();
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
          const now = await invitationDatabaseTime(tx);
          if (!locked || !eligible(locked) || invitationState(locked, now) !== "pending") throw provisioningUnavailable();
          const synthetic = locked.verificationMode === "legacy" || integrations?.NODE_ENV === "development" || integrations?.NODE_ENV === "test";
          const trusted = locked.verificationMode === "email" && integrations?.TRUST_INVITATION_MAILBOX_PROOF &&
            integrations.NODE_ENV === "production" && integrations.EMAIL_PROVIDER === "resend" &&
            await tx.auditEvent.findFirst({ where: { organizationId: locked.organizationId, action: "invitation.created",
              subjectType: "invitation", subjectKey: locked.id, detail: { path: ["mailboxProofEligible"], equals: true } }, select: { id: true } });
          // PostgreSQL resolves concurrent inserts across organizations. Existing accounts,
          // including disabled accounts, are never updated by this insert.
          const [user] = await insertInvitedAccount(tx, {
            normalizedEmail: locked.normalizedEmail, displayName: input.displayName, passwordHash,
            ...(synthetic ? { identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only" } :
              trusted ? { identityOrigin: "email_invitation", emailRecoveryPolicy: "verified_email",
                emailVerifiedAt: now, emailVerificationMethod: "email_invitation" } : {}),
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
