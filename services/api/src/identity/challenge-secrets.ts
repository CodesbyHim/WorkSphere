import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { normalizeEmail } from "./email.js";
import type { IdentityPurpose } from "./challenge-policy.js";

function decodeOpaque(value: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") === value) return bytes;
}

export const isCanonicalIdentityToken = (value: string) => decodeOpaque(value) !== undefined;

export function identityTokenDigest(purpose: IdentityPurpose, token: string) {
  const bytes = decodeOpaque(token);
  return bytes && createHash("sha256").update(`worksphere:identity-proof:v1\0${purpose}\0`).update(bytes).digest();
}

export function canonicalIdentityRecipient(value: string) {
  if (value.length > 320) return;
  const normalized = normalizeEmail(value);
  if (normalized.length <= 320 && /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(normalized)) return normalized;
}

type KeySet = { currentVersion: string; versions: Readonly<Record<string, string>> };
export type IdentityKeyConfig = { fingerprints: KeySet; encryption: KeySet };
function readKeys({ currentVersion, versions }: KeySet) {
  const keys = new Map<string, Buffer>();
  const entries = Object.entries(versions);
  if (entries.length > 8) throw new Error("Invalid identity key configuration.");
  for (const [version, value] of entries) {
    const key = decodeOpaque(value);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(version) || !key) throw new Error("Invalid identity key configuration.");
    keys.set(version, key);
  }
  if (!keys.has(currentVersion)) throw new Error("Invalid identity key configuration.");
  return { currentVersion, keys };
}

type RecipientScope = { kind: "intake" | "challenge"; id: string; purpose: IdentityPurpose };
type DeliveryScope = { deliveryId: string; challengeId: string; purpose: IdentityPurpose };
export type EncryptedRecipient = {
  recipientCiphertext: Uint8Array<ArrayBuffer>;
  recipientNonce: Uint8Array<ArrayBuffer>;
  encryptionKeyVersion: string;
};
const associatedData = ({ kind, id, purpose }: RecipientScope) =>
  Buffer.from(JSON.stringify(["worksphere:identity-recipient:v1", kind, purpose, id]));
const deliveryData = ({ deliveryId, challengeId, purpose }: DeliveryScope) =>
  Buffer.from(JSON.stringify(["worksphere:identity-delivery:v1", purpose, challengeId, deliveryId]));

export function createIdentityChallengeSecrets(config: IdentityKeyConfig) {
  const fingerprints = readKeys(config.fingerprints);
  const encryption = readKeys(config.encryption);
  for (const key of fingerprints.keys.values()) {
    if ([...encryption.keys.values()].some(encryptionKey => key.equals(encryptionKey))) {
      throw new Error("Identity fingerprint and encryption keys must be distinct.");
    }
  }
  function keyedDigest(scope: string, value: string, version: string) {
    const key = fingerprints.keys.get(version);
    if (!key) throw new Error("Identity fingerprint key unavailable.");
    return createHmac("sha256", key).update(JSON.stringify(["worksphere:identity-hmac:v1", version, scope, value])).digest();
  }
  function seal(context: Buffer, value: string) {
    const keyVersion = encryption.currentVersion;
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryption.keys.get(keyVersion)!, nonce);
    cipher.setAAD(context);
    return { keyVersion, nonce, ciphertext: Buffer.concat([cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]) };
  }
  function open(context: Buffer, secret: { keyVersion: string; nonce: Uint8Array; ciphertext: Uint8Array }) {
    try {
      const key = encryption.keys.get(secret.keyVersion);
      if (!key) throw new Error();
      const bytes = Buffer.from(secret.ciphertext);
      const decipher = createDecipheriv("aes-256-gcm", key, secret.nonce);
      decipher.setAAD(context);
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
    } catch { throw new Error("Identity encrypted data unavailable."); }
  }
  return {
    encryptionKeyVersion: encryption.currentVersion,
    recipientFingerprint(recipient: string, version = fingerprints.currentVersion) {
      const canonical = canonicalIdentityRecipient(recipient);
      if (!canonical) throw new Error("Invalid identity recipient.");
      return { fingerprintKeyVersion: version, recipientFingerprint: keyedDigest("recipient", canonical, version) };
    },
    admissionFingerprint(scope: "peer" | "recipient" | "account" | "token", value: string) {
      return keyedDigest(`admission:${scope}`, value, fingerprints.currentVersion).toString("hex");
    },
    encryptRecipient(scope: RecipientScope, recipient: string): EncryptedRecipient {
      const { keyVersion, nonce, ciphertext } = seal(associatedData(scope), recipient);
      return { encryptionKeyVersion: keyVersion, recipientNonce: nonce, recipientCiphertext: ciphertext };
    },
    decryptRecipient(scope: RecipientScope, encrypted: EncryptedRecipient) {
      try {
        return open(associatedData(scope), { keyVersion: encrypted.encryptionKeyVersion,
          nonce: encrypted.recipientNonce, ciphertext: encrypted.recipientCiphertext });
      } catch {
        throw new Error("Identity recipient data unavailable.");
      }
    },
    encryptDeliveryToken(scope: DeliveryScope, token: string) {
      if (!isCanonicalIdentityToken(token)) throw new Error("Invalid identity delivery token.");
      return seal(deliveryData(scope), token);
    },
    decryptDeliveryToken(scope: DeliveryScope, encrypted: Parameters<typeof open>[1]) {
      return open(deliveryData(scope), encrypted);
    },
  };
}

export type IdentityChallengeSecrets = ReturnType<typeof createIdentityChallengeSecrets>;
