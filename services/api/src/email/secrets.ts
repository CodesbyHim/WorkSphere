import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { IntegrationEnvironment } from "../config/integrations.js";

export type SecretScope = { organizationId: string; invitationId: string; deliveryId: string };
export type EncryptedToken = { ciphertext: Uint8Array; nonce: Uint8Array; keyVersion: string };
const aad = (scope: SecretScope) => Buffer.from(JSON.stringify(["invitation-v1", scope.organizationId, scope.invitationId, scope.deliveryId]));
function key(config: IntegrationEnvironment, version: string) {
  const keys = JSON.parse(config.INVITATION_TOKEN_ENCRYPTION_KEYS ?? "{}") as Record<string, string>;
  if (!Object.hasOwn(keys, version)) throw new Error("INVITATION_KEY_UNAVAILABLE");
  const result = Buffer.from(keys[version], "base64url");
  if (result.length !== 32) throw new Error("INVITATION_KEY_INVALID");
  return result;
}
export function encryptInvitationToken(config: IntegrationEnvironment, scope: SecretScope, token: string) {
  const keyVersion = config.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION!;
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(config, keyVersion), nonce);
  cipher.setAAD(aad(scope));
  return { keyVersion, nonce, ciphertext: Buffer.concat([cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]) };
}
// Called only by delivery and controlled rotation code, never an HTTP handler.
export function decryptInvitationToken(config: IntegrationEnvironment, scope: SecretScope, secret: EncryptedToken): string {
  try {
    const bytes = Buffer.from(secret.ciphertext);
    const decipher = createDecipheriv("aes-256-gcm", key(config, secret.keyVersion), secret.nonce);
    decipher.setAAD(aad(scope));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
  } catch { throw new Error("INVITATION_SECRET_UNAVAILABLE"); }
}
