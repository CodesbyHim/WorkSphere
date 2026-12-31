import { z } from "zod";
import { canonicalIdentityRecipient } from "../identity/challenge-secrets.js";

const bool = z.enum(["true", "false"]).default("false").transform(value => value === "true");
const boundedInt = (min: number, max: number, fallback: number) => z
  .string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max)).default(fallback);
const url = (protocol: RegExp) => z.url({ protocol }).refine(value => {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
});
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(value => value === "" ? undefined : value, schema.optional());
const recipient = z.string().transform((value, ctx) => {
  const email = canonicalIdentityRecipient(value);
  if (email) return email;
  ctx.addIssue({ code: "custom", message: "Expected a valid recipient email address." });
  return z.NEVER;
});
const base = z.object({
  INTEGRATIONS_ENABLED: bool,
  EMAIL_PROVIDER: z.enum(["disabled", "mailpit", "resend"]).default("disabled"),
  EMAIL_FROM: optional(z.email()),
  FRONTEND_ORIGIN: url(/^https?$/).refine(value => new URL(value).pathname === "/").optional(),
  AUTH_TRUSTED_ORIGIN: url(/^https?$/).optional(),
  MAILPIT_HOST: z.string().trim().min(1).max(253).default("mailpit"),
  MAILPIT_PORT: boundedInt(1, 65535, 1025),
  RESEND_API_KEY: optional(z.string().regex(/^re_[A-Za-z0-9_-]{12,}$/)),
  RESEND_TEST_SENDER_RECIPIENT: optional(recipient),
  RESEND_WEBHOOK_SIGNING_SECRET: optional(z.string()
    .regex(/^whsec_(?:[A-Za-z0-9+/]{16,}|[A-Za-z0-9_-]{16,})={0,2}$/)
    .refine(value => {
      const encoded = value.slice("whsec_".length);
      const padding = encoded.length - encoded.replace(/=+$/, "").length;
      return padding === 0 || (encoded.length % 4 === 0 &&
        encoded.length - padding > 0 && (padding === 1 ?
          (encoded.length - padding) % 4 === 3 : (encoded.length - padding) % 4 === 2));
    })),
  INVITATION_VERIFICATION_MODE: z.enum(["legacy", "email"]).default("legacy"),
  TRUST_INVITATION_MAILBOX_PROOF: bool,
  ACCOUNT_EMAIL_VERIFICATION_ENABLED: bool,
  REGISTRATION_ENABLED: bool,
  REGISTRATION_ALLOWED_RECIPIENTS: optional(z.string().transform(value => value.split(","))
    .pipe(z.array(recipient).max(100)).transform(values => new Set(values))),
  PASSWORD_RECOVERY_ENABLED: bool,
  INVITATION_TOKEN_ENCRYPTION_KEYS: optional(z.string()),
  INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: optional(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)),
  OBJECT_STORAGE_PROVIDER: z.enum(["disabled", "rustfs", "r2", "supabase"]).default("disabled"),
  OBJECT_STORAGE_ENDPOINT: optional(url(/^https?$/)),
  OBJECT_STORAGE_REGION: optional(z.string().trim().min(1).max(64)),
  OBJECT_STORAGE_BUCKET: optional(z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)),
  OBJECT_STORAGE_ACCESS_KEY_ID: optional(z.string().min(8)),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: optional(z.string().min(16)),
  ATTACHMENT_MAX_BYTES: boundedInt(1, 10_485_760, 10_485_760),
  DOWNLOAD_URL_EXPIRY_SECONDS: boundedInt(60, 60, 60),
  EMAIL_API_TIMEOUT_MS: boundedInt(1_000, 30_000, 10_000),
  EMAIL_RETRY_MAX_ATTEMPTS: boundedInt(1, 8, 8),
  EMAIL_RETRY_DEADLINE_HOURS: boundedInt(1, 23, 23),
  ATTACHMENT_UPLOAD_CONCURRENCY: boundedInt(1, 32, 4),
  EMAIL_DELIVERY_RETENTION_DAYS: boundedInt(1, 365, 90),
  WEBHOOK_DETAIL_RETENTION_DAYS: boundedInt(1, 365, 90),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: z.enum(["true", "false"]).default("false"),
}).superRefine((config, ctx) => {
  const enabled = config.EMAIL_PROVIDER !== "disabled";
  const storage = config.OBJECT_STORAGE_PROVIDER !== "disabled";
  if (config.TRUST_INVITATION_MAILBOX_PROOF && (config.NODE_ENV !== "production" ||
      config.EMAIL_PROVIDER !== "resend" || config.INVITATION_VERIFICATION_MODE !== "email")) {
    ctx.addIssue({ code: "custom", path: ["TRUST_INVITATION_MAILBOX_PROOF"], message: "Mailbox proof requires trusted production email invitations." });
  }
  for (const flag of ["ACCOUNT_EMAIL_VERIFICATION_ENABLED", "REGISTRATION_ENABLED", "PASSWORD_RECOVERY_ENABLED"] as const) {
    if (config[flag] && !enabled) ctx.addIssue({ code: "custom", path: [flag], message: "This feature requires email delivery." });
  }
  if (config.INVITATION_VERIFICATION_MODE === "email" && !enabled) {
    ctx.addIssue({ code: "custom", path: ["EMAIL_PROVIDER"], message: "Email verification requires a delivery provider." });
  }
  if (config.NODE_ENV === "production" && enabled && config.INVITATION_VERIFICATION_MODE !== "email") {
    ctx.addIssue({ code: "custom", path: ["INVITATION_VERIFICATION_MODE"], message: "Production email requires recipient verification." });
  }
  if (config.INTEGRATIONS_ENABLED && (!enabled || !storage)) {
    ctx.addIssue({ code: "custom", path: ["INTEGRATIONS_ENABLED"], message: "Enabled integrations require email and object storage providers." });
  }
  if (enabled) {
    if (!config.EMAIL_FROM) ctx.addIssue({ code: "custom", path: ["EMAIL_FROM"], message: "A sender address is required when email delivery is enabled." });
    if (!config.FRONTEND_ORIGIN) ctx.addIssue({ code: "custom", path: ["FRONTEND_ORIGIN"], message: "A trusted frontend origin is required when email delivery is enabled." });
    if (!config.AUTH_TRUSTED_ORIGIN || config.AUTH_TRUSTED_ORIGIN !== config.FRONTEND_ORIGIN) {
      ctx.addIssue({ code: "custom", path: ["AUTH_TRUSTED_ORIGIN"], message: "Email links must use the same trusted origin as browser authentication." });
    }
    if (!config.INVITATION_TOKEN_ENCRYPTION_KEYS || !config.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION) {
      ctx.addIssue({ code: "custom", path: ["INVITATION_TOKEN_ENCRYPTION_KEYS"], message: "Invitation encryption key material and current version are required when email delivery is enabled." });
    } else {
      try {
        const keyset = JSON.parse(config.INVITATION_TOKEN_ENCRYPTION_KEYS) as Record<string, unknown>;
        if (!keyset || typeof keyset !== "object" || Array.isArray(keyset) ||
            Object.keys(keyset).length < 1 || Object.keys(keyset).length > 8 ||
            Object.entries(keyset).some(([version, value]) => !/^[A-Za-z0-9._-]{1,64}$/.test(version) ||
              typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value) || Buffer.from(value, "base64url").length !== 32) ||
            !Object.hasOwn(keyset, config.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION)) {
          ctx.addIssue({ code: "custom", path: ["INVITATION_TOKEN_ENCRYPTION_KEYS"], message: "Encryption keys must be a versioned JSON object of 32-byte base64url keys containing the current version." });
        }
      } catch {
        ctx.addIssue({ code: "custom", path: ["INVITATION_TOKEN_ENCRYPTION_KEYS"], message: "Encryption keys must be a valid versioned JSON object." });
      }
    }
  }
  if (config.EMAIL_PROVIDER === "resend" && (!config.RESEND_API_KEY || !config.RESEND_WEBHOOK_SIGNING_SECRET)) {
    ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "Resend API and webhook signing secrets are required for Resend." });
  }
  const testingSender = config.EMAIL_PROVIDER === "resend" && config.EMAIL_FROM?.toLowerCase() === "onboarding@resend.dev";
  if (testingSender !== Boolean(config.RESEND_TEST_SENDER_RECIPIENT)) {
    ctx.addIssue({ code: "custom", path: ["RESEND_TEST_SENDER_RECIPIENT"],
      message: "The Resend testing sender requires one configured test recipient. Other senders must omit it." });
  }
  if (config.OBJECT_STORAGE_PROVIDER !== "disabled" && (!config.OBJECT_STORAGE_ENDPOINT || !config.OBJECT_STORAGE_REGION ||
      !config.OBJECT_STORAGE_BUCKET || !config.OBJECT_STORAGE_ACCESS_KEY_ID || !config.OBJECT_STORAGE_SECRET_ACCESS_KEY)) {
    ctx.addIssue({ code: "custom", path: ["OBJECT_STORAGE_ENDPOINT"], message: "Endpoint, region, bucket and credentials are required for object storage." });
  }
  if (["r2", "supabase"].includes(config.OBJECT_STORAGE_PROVIDER) && config.OBJECT_STORAGE_ENDPOINT && !/^https:\/\//.test(config.OBJECT_STORAGE_ENDPOINT)) {
    ctx.addIssue({ code: "custom", path: ["OBJECT_STORAGE_ENDPOINT"], message: "Hosted object storage requires HTTPS." });
  }
  if (config.NODE_ENV === "production") {
    if (config.AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING === "true") {
      ctx.addIssue({ code: "custom", path: ["AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING"], message: "Manual invitation provisioning is forbidden in production." });
    }
    if (config.EMAIL_PROVIDER === "mailpit" || config.OBJECT_STORAGE_PROVIDER === "rustfs") {
      ctx.addIssue({ code: "custom", path: ["EMAIL_PROVIDER"], message: "Development-only providers are forbidden in production." });
    }
    if (config.INTEGRATIONS_ENABLED && (config.EMAIL_PROVIDER !== "resend" || !["r2", "supabase"].includes(config.OBJECT_STORAGE_PROVIDER) || config.INVITATION_VERIFICATION_MODE !== "email")) {
      ctx.addIssue({ code: "custom", path: ["INTEGRATIONS_ENABLED"], message: "Production integrations require Resend, hosted S3 storage and email invitation verification." });
    }
    if (enabled && config.FRONTEND_ORIGIN && !config.FRONTEND_ORIGIN.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["FRONTEND_ORIGIN"], message: "Production frontend origin must use HTTPS." });
    }
    if (config.AUTH_TRUSTED_ORIGIN && !config.AUTH_TRUSTED_ORIGIN.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["AUTH_TRUSTED_ORIGIN"], message: "Production trusted browser origin must use HTTPS." });
    }
  }
});

const integrationKeys = Object.keys(base.shape) as Array<keyof typeof base.shape>;

export function parseIntegrationEnvironment(input: Record<string, string | number | undefined>) {
  const projected = Object.fromEntries(integrationKeys.map(key => [key, input[key]]));
  return base.safeParse(projected);
}

export type IntegrationEnvironment = z.infer<typeof base>;
