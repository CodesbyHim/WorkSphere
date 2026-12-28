import type { PrismaClient } from "../generated/prisma/client.js";
import type { Prisma } from "../generated/prisma/client.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SafeIdentity } from "./credentials.js";
import { AuthenticationError, createCredentialService } from "./credentials.js";
import { createIdentityRepository, lockSessionAccount } from "./identity.repository.js";
import { createTokenService, opaqueToken, SESSION_MS, tokenDigest } from "./tokens.js";

type SessionRow = { id: string; user_id: string; expires_at: Date; revoked_at: Date | null; disabled_at: Date | null };
const identitySelect = { id: true, normalizedEmail: true, displayName: true, platformAdmin: true } as const;

export function createSessionService(prisma: PrismaClient, jwtSecret: string) {
  const tokens = createTokenService(jwtSecret);
  const credentials = createCredentialService(createIdentityRepository(prisma));
  async function identifyRefresh(refreshToken: string, csrfHeader: string, csrfCookie: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(refreshToken)) throw new AuthenticationError();
    const token = await prisma.refreshToken.findUnique({ where: { digest: tokenDigest(refreshToken) },
      select: { id: true, sessionId: true, session: { select: { userId: true } } } });
    if (!token) throw new AuthenticationError();
    const expected = Buffer.from(createHmac("sha256", Buffer.from(jwtSecret, "base64url"))
      .update(`csrf:${token.sessionId}`).digest("base64url"));
    const matches = (value: string) => Buffer.byteLength(value) === expected.length
      && timingSafeEqual(Buffer.from(value), expected);
    if (!matches(csrfHeader) || !matches(csrfCookie)) throw new AuthenticationError();
    return token;
  }
  async function lockSession(tx: Prisma.TransactionClient, id: string, userId: string) {
    const account = await lockSessionAccount(tx, userId);
    if (!account) return;
    const [row] = await tx.$queryRaw<Omit<SessionRow, "disabled_at">[]>`SELECT id, user_id, expires_at, revoked_at
      FROM auth_sessions WHERE id=${id}::uuid AND user_id=${userId}::uuid FOR UPDATE`;
    if (row) return { ...row, disabled_at: account.disabledAt };
  }
  async function audit(tx: Prisma.TransactionClient, userId: string, sessionId: string, action: string, requestId: string) {
    await tx.auditEvent.create({ data: { actorKind: "user", actorUserId: userId, action,
      subjectType: "session", subjectKey: sessionId, requestId } });
  }
  async function revoke(tx: Prisma.TransactionClient, row: SessionRow, reason: string, action: string, requestId: string) {
    if (row.revoked_at) return;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=GREATEST(clock_timestamp(),created_at),
      revoke_reason=${reason} WHERE id=${row.id}::uuid`;
    await tx.$executeRaw`UPDATE refresh_tokens SET used_at=GREATEST(clock_timestamp(),issued_at)
      WHERE session_id=${row.id}::uuid AND used_at IS NULL`;
    await audit(tx, row.user_id, row.id, action, requestId);
  }
  return {
    tokens,
    async login(email: string, password: string, requestId: string) {
      const { identity, credentialVersion } = await credentials.verifyCredentials(email, password);
      const refreshToken = opaqueToken();
      const expiresAt = new Date(Date.now() + SESSION_MS);
      const session = await prisma.$transaction(async (tx) => {
        const current = await lockSessionAccount(tx, identity.id);
        if (!current || current.disabledAt || current.credentialVersion !== credentialVersion) throw new AuthenticationError();
        const created = await tx.authSession.create({ data: { userId: identity.id, expiresAt } });
        await tx.refreshToken.create({ data: { sessionId: created.id, digest: tokenDigest(refreshToken), expiresAt } });
        await audit(tx, identity.id, created.id, "session.created", requestId);
        return created;
      });
      return { identity, sessionId: session.id, refreshToken, accessToken: await tokens.issue(identity.id, session.id, expiresAt), expiresAt };
    },
    async refresh(refreshToken: string, requestId: string, csrfHeader: string, csrfCookie: string) {
      const old = await identifyRefresh(refreshToken, csrfHeader, csrfCookie);
      const nextToken = opaqueToken();
      const outcome = await prisma.$transaction(async (tx) => {
        const row = await lockSession(tx, old.sessionId, old.session.userId);
        if (!row || row.revoked_at || row.disabled_at || row.expires_at <= new Date()) return null;
        const current = await tx.refreshToken.findUnique({ where: { id: old.id } });
        if (!current) return null;
        if (current.usedAt) {
          await revoke(tx, row, "refresh_reuse", "refresh.reuse_detected", requestId);
          return null; // Commit revocation before reporting authentication failure.
        }
        if (current.expiresAt <= new Date()) return null;
        await tx.$executeRaw`UPDATE refresh_tokens SET used_at=GREATEST(clock_timestamp(),issued_at)
          WHERE id=${old.id}::uuid AND used_at IS NULL`;
        await tx.refreshToken.create({ data: { sessionId: row.id, predecessorId: old.id,
          digest: tokenDigest(nextToken), expiresAt: row.expires_at } });
        return { userId: row.user_id, sessionId: row.id, expiresAt: row.expires_at };
      });
      if (!outcome) throw new AuthenticationError();
      return { refreshToken: nextToken, accessToken: await tokens.issue(outcome.userId, outcome.sessionId, outcome.expiresAt),
        sessionId: outcome.sessionId, expiresAt: outcome.expiresAt };
    },
    async authenticate(accessToken: string): Promise<{ identity: SafeIdentity; sessionId: string }> {
      let claims: { userId: string; sessionId: string };
      try { claims = await tokens.verify(accessToken); } catch { throw new AuthenticationError(); }
      const session = await prisma.authSession.findUnique({ where: { id: claims.sessionId },
        include: { user: { select: { ...identitySelect, disabledAt: true } } } });
      if (!session || session.userId !== claims.userId || session.revokedAt || session.expiresAt <= new Date()
        || session.user.disabledAt) throw new AuthenticationError();
      const { disabledAt: _disabledAt, ...identity } = session.user;
      void _disabledAt;
      return { identity, sessionId: session.id };
    },
    async hasRefreshableSession(refreshToken: string): Promise<boolean> {
      if (!/^[A-Za-z0-9_-]{43}$/.test(refreshToken)) return false;
      const now = new Date();
      return Boolean(await prisma.refreshToken.findFirst({
        where: {
          digest: tokenDigest(refreshToken), usedAt: null, expiresAt: { gt: now },
          session: { revokedAt: null, expiresAt: { gt: now }, user: { disabledAt: null } },
        },
        select: { id: true },
      }));
    },
    async logout(sessionId: string, userId: string, requestId: string) {
      await prisma.$transaction(async (tx) => {
        const row = await lockSession(tx, sessionId, userId);
        if (row) await revoke(tx, row, "logout", "session.revoked", requestId);
      });
    },
    async logoutWithRefresh(refreshToken: string, requestId: string, csrfHeader: string, csrfCookie: string) {
      const token = await identifyRefresh(refreshToken, csrfHeader, csrfCookie);
      await prisma.$transaction(async (tx) => {
        const row = await lockSession(tx, token.sessionId, token.session.userId);
        const now = new Date();
        if (!row || row.revoked_at || row.disabled_at || row.expires_at <= now) throw new AuthenticationError();
        const current = await tx.refreshToken.findUnique({ where: { id: token.id } });
        if (!current || current.usedAt || current.expiresAt <= now) throw new AuthenticationError();
        await revoke(tx, row, "logout", "session.revoked", requestId);
      });
    },
  };
}
