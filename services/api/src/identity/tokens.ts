import { randomBytes, randomUUID, createHash } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

export const ACCESS_SECONDS = 15 * 60;
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const opaqueToken = () => randomBytes(32).toString("base64url");
export const tokenDigest = (token: string) => createHash("sha256").update(token).digest();

export function createTokenService(secret: string) {
  const key = Buffer.from(secret, "base64url");
  const issuer = "worksphere-api";
  const audience = "worksphere-web";
  return {
    async issue(userId: string, sessionId: string, expiresAt: Date) {
      const maxAge = Math.min(ACCESS_SECONDS, Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)));
      return new SignJWT({ sid: sessionId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(userId).setIssuer(issuer).setAudience(audience)
        .setJti(randomUUID()).setIssuedAt().setExpirationTime(`${maxAge}s`).sign(key);
    },
    async verify(token: string) {
      const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"], issuer, audience, maxTokenAge: "15m",
        requiredClaims: ["sub", "sid", "jti", "iat", "exp"] });
      if (typeof payload.sub !== "string" || typeof payload.sid !== "string"
        || typeof payload.jti !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.sid)
        || typeof payload.iat !== "number" || typeof payload.exp !== "number"
        || payload.exp - payload.iat > ACCESS_SECONDS) throw new Error("Invalid token claims");
      return { userId: payload.sub, sessionId: payload.sid };
    },
  };
}
