import { describe, expect, it } from "vitest";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { permitsEmailDelivery, permitsRegistration } from "../src/email/recipient-policy.js";

const key = Buffer.alloc(32, 19).toString("base64url");
const local = {
  INTEGRATIONS_ENABLED: "true", EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "worksphere@example.test",
  FRONTEND_ORIGIN: "http://127.0.0.1:3000", AUTH_TRUSTED_ORIGIN: "http://127.0.0.1:3000", INVITATION_VERIFICATION_MODE: "email",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ local_v1: key }),
  INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "local_v1", OBJECT_STORAGE_PROVIDER: "rustfs",
  OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000", OBJECT_STORAGE_REGION: "us-east-1",
  OBJECT_STORAGE_BUCKET: "worksphere-local", OBJECT_STORAGE_ACCESS_KEY_ID: "local-access-key",
  OBJECT_STORAGE_SECRET_ACCESS_KEY: "local-secret-access-key-placeholder",
};
const production = {
  ...local, NODE_ENV: "production", EMAIL_PROVIDER: "resend", EMAIL_FROM: "noreply@example.com",
  FRONTEND_ORIGIN: "https://app.example.com", AUTH_TRUSTED_ORIGIN: "https://app.example.com", RESEND_API_KEY: "re_0123456789012345",
  RESEND_WEBHOOK_SIGNING_SECRET: "whsec_0123456789012345", OBJECT_STORAGE_PROVIDER: "r2",
  OBJECT_STORAGE_ENDPOINT: "https://account.r2.cloudflarestorage.com", OBJECT_STORAGE_BUCKET: "worksphere",
  OBJECT_STORAGE_ACCESS_KEY_ID: "synthetic-r2-access", OBJECT_STORAGE_SECRET_ACCESS_KEY: "synthetic-r2-secret-placeholder",
};
const productionSupabase = {
  ...production, OBJECT_STORAGE_PROVIDER: "supabase",
  OBJECT_STORAGE_ENDPOINT: "https://project-ref.storage.supabase.co/storage/v1/s3",
};
const invalidConfigurations: Array<[string, Record<string, string | undefined>]> = [
  ["frontend origin with a path", { ...local, FRONTEND_ORIGIN: "http://127.0.0.1:3000/untrusted" }],
  ["email mode without a provider", { INVITATION_VERIFICATION_MODE: "email" }],
  ["production mail without recipient verification", { ...production, INVITATION_VERIFICATION_MODE: "legacy" }],
  ["missing encryption key", { ...local, INVITATION_TOKEN_ENCRYPTION_KEYS: undefined }],
  ["missing storage credential", { ...local, OBJECT_STORAGE_SECRET_ACCESS_KEY: undefined }],
  ["missing webhook secret", { ...production, RESEND_WEBHOOK_SIGNING_SECRET: undefined }],
  ["malformed webhook secret", { ...production, RESEND_WEBHOOK_SIGNING_SECRET: "invalid-secret-format" }],
  ["manual production provisioning", { ...production, AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" }],
  ["production Mailpit", { ...production, EMAIL_PROVIDER: "mailpit", RESEND_API_KEY: undefined, RESEND_WEBHOOK_SIGNING_SECRET: undefined }],
  ["insecure production storage", { ...production, OBJECT_STORAGE_ENDPOINT: "http://insecure.example.com" }],
  ["insecure production Supabase storage", { ...productionSupabase, OBJECT_STORAGE_ENDPOINT: "http://project-ref.storage.supabase.co/storage/v1/s3" }],
  ["untrusted email origin", { ...local, AUTH_TRUSTED_ORIGIN: "http://127.0.0.1:3001" }],
  ["insecure production auth origin", { ...production, AUTH_TRUSTED_ORIGIN: "http://app.example.com" }],
  ["oversize attachment setting", { ...local, ATTACHMENT_MAX_BYTES: "10485761" }],
  ["long download URL expiry", { ...local, DOWNLOAD_URL_EXPIRY_SECONDS: "61" }],
];

describe("integration environment", () => {
  it("keeps integrations disabled by default for existing local and CI environments", () => {
    expect(parseIntegrationEnvironment({ NODE_ENV: "test", UNRELATED: "ignored" })).toMatchObject({
      success: true, data: { INTEGRATIONS_ENABLED: false, EMAIL_PROVIDER: "disabled", OBJECT_STORAGE_PROVIDER: "disabled" },
    });
  });

  it("accepts synthetic local Mailpit and RustFS settings without external accounts", () => {
    expect(parseIntegrationEnvironment(local).success).toBe(true);
  });

  it("accepts complete secure production settings", () => {
    expect(parseIntegrationEnvironment(production).success).toBe(true);
  });

  it("canonicalizes the registration allowlist and the Resend testing recipient", () => {
    const result = parseIntegrationEnvironment({ ...production, EMAIL_FROM: "Onboarding@Resend.dev",
      REGISTRATION_ALLOWED_RECIPIENTS: " Demo@Example.test , backup@example.test, DEMO@example.test ",
      RESEND_TEST_SENDER_RECIPIENT: " Demo@Example.test ",
    });
    expect(result).toMatchObject({ success: true, data: {
      REGISTRATION_ALLOWED_RECIPIENTS: new Set(["demo@example.test", "backup@example.test"]),
      RESEND_TEST_SENDER_RECIPIENT: "demo@example.test",
    } });
    if (!result.success) throw new Error("Synthetic testing sender config is invalid.");
    expect(permitsRegistration(result.data, "demo@example.test")).toBe(true);
    expect(permitsRegistration(result.data, "backup@example.test")).toBe(false);
    expect(permitsEmailDelivery(result.data, "backup@example.test")).toBe(false);
  });

  it.each([" ", "fixture", "demo@example.test,", "demo@example.test,broken"])(
    "rejects a malformed allowlist without retaining the supplied addresses", value => {
      const result = parseIntegrationEnvironment({ ...production, REGISTRATION_ALLOWED_RECIPIENTS: value });
      expect(result.success).toBe(false);
      if (!result.success) expect(JSON.stringify(result.error.issues)).not.toContain("demo@example.test");
    },
  );

  it("requires exactly one testing recipient for the Resend testing sender", () => {
    const testing = { ...production, EMAIL_FROM: "onboarding@resend.dev" };
    for (const value of [undefined, "", "demo@example.test,other@example.test"]) {
      expect(parseIntegrationEnvironment({ ...testing, RESEND_TEST_SENDER_RECIPIENT: value }).success).toBe(false);
    }
    expect(parseIntegrationEnvironment({ ...production, RESEND_TEST_SENDER_RECIPIENT: "demo@example.test" }).success).toBe(false);
  });

  it("accepts standard Base64 webhook secrets with plus, slash and valid padding", () => {
    const encoded = Buffer.alloc(32, 251).toString("base64");
    expect(encoded).toContain("+");
    expect(encoded).toContain("/");
    for (const secret of [`whsec_${encoded}`, `whsec_${encoded.replace(/=+$/, "")}`,
      `whsec_${Buffer.alloc(31, 251).toString("base64")}`]) {
      expect(parseIntegrationEnvironment({ ...production, RESEND_WEBHOOK_SIGNING_SECRET: secret }).success).toBe(true);
    }
  });

  it.each(["whsec_abc+def/ghi=jklmnop", "whsec_abcdefghijklmnop=", "whsec_abcdefghijklmnop==",
    "whsec_abcdefghijklmnop===", "whsec_abcdefghijklmnop!", "whsec_abc+def_ghijklmnop"])(
    "rejects malformed webhook secret %s", secret => {
      expect(parseIntegrationEnvironment({ ...production, RESEND_WEBHOOK_SIGNING_SECRET: secret }).success).toBe(false);
    });

  it("accepts Supabase hosted S3 storage for production integrations", () => {
    expect(parseIntegrationEnvironment(productionSupabase).success).toBe(true);
  });

  it("allows production to keep all integrations disabled without requiring new integration settings", () => {
    expect(parseIntegrationEnvironment({ NODE_ENV: "production", FRONTEND_ORIGIN: "http://127.0.0.1:3000" }).success).toBe(true);
  });

  it("accepts template-style empty optional secret values while providers are disabled", () => {
    expect(parseIntegrationEnvironment({
      EMAIL_PROVIDER: "disabled", EMAIL_FROM: "", RESEND_API_KEY: "", RESEND_WEBHOOK_SIGNING_SECRET: "",
      INVITATION_TOKEN_ENCRYPTION_KEYS: "", INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "",
      OBJECT_STORAGE_PROVIDER: "disabled", OBJECT_STORAGE_ENDPOINT: "http://rustfs:9000",
      OBJECT_STORAGE_REGION: "us-east-1", OBJECT_STORAGE_BUCKET: "worksphere-local",
      OBJECT_STORAGE_ACCESS_KEY_ID: "local-access-key", OBJECT_STORAGE_SECRET_ACCESS_KEY: "local-secret-access-key-placeholder",
    }).success).toBe(true);
  });

  it("accepts blank optional storage fields from the disabled production template", () => {
    expect(parseIntegrationEnvironment({
      NODE_ENV: "production", AUTH_TRUSTED_ORIGIN: "https://app.example.com",
      OBJECT_STORAGE_PROVIDER: "disabled", OBJECT_STORAGE_ENDPOINT: "", OBJECT_STORAGE_REGION: "",
      OBJECT_STORAGE_BUCKET: "", OBJECT_STORAGE_ACCESS_KEY_ID: "", OBJECT_STORAGE_SECRET_ACCESS_KEY: "",
    })).toMatchObject({ success: true, data: { OBJECT_STORAGE_ENDPOINT: undefined } });
  });

  it.each(["OBJECT_STORAGE_ENDPOINT", "OBJECT_STORAGE_REGION", "OBJECT_STORAGE_BUCKET",
    "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY"])(
    "still requires %s when storage is enabled", field => {
      expect(parseIntegrationEnvironment({ ...production, [field]: "" }).success).toBe(false);
    },
  );

  it.each(["", "://invalid", "https://"])("rejects malformed enabled endpoint %j without throwing", endpoint => {
    expect(parseIntegrationEnvironment({ ...production, OBJECT_STORAGE_ENDPOINT: endpoint }).success).toBe(false);
  });

  it.each(invalidConfigurations)("fails closed for %s configuration", (_name, config) => {
    expect(parseIntegrationEnvironment(config).success).toBe(false);
  });
});
