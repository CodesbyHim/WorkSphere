import { z } from "zod";

const port = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65535));
const boundedInteger = (min: number, max: number, fallback: number) => z.union([
  z.string().regex(/^\d+$/).transform(Number), z.number().int(),
]).pipe(z.number().int().min(min).max(max)).default(fallback);
const host = z.union([z.ipv4(), z.ipv6(), z.hostname()]);
const httpOrigin = z.url({ protocol: /^https?$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
});
const environment = z.object({
  API_DOCS_ENABLED: z.enum(["true", "false"]).default("false"),
  SSE_MAX_CONNECTIONS: boundedInteger(1, 100, 100),
  SSE_MAX_CONNECTIONS_PER_USER: boundedInteger(1, 5, 5),
  SSE_HEARTBEAT_MS: boundedInteger(5_000, 60_000, 25_000),
  SSE_REVALIDATE_MS: boundedInteger(10_000, 120_000, 60_000),
  API_HOST: z.union([z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  API_PORT: port.default(4000),
  POSTGRES_HOST: host.default("127.0.0.1"),
  POSTGRES_PORT: port.default(5432),
  POSTGRES_DB: z.string().trim().min(1).default("worksphere_dev"),
  POSTGRES_USER: z.string().trim().min(1).default("worksphere_dev"),
  POSTGRES_PASSWORD: z.string().min(1),
  REDIS_HOST: host.default("127.0.0.1"),
  REDIS_PORT: port.default(6379),
  REDIS_PASSWORD: z.string().min(1),
  ANALYTICS_BASE_URL: httpOrigin.default("http://127.0.0.1:8000"),
  ANALYTICS_INTERNAL_SECRET: z.string().min(32).optional(),
  AUTH_JWT_SECRET: z.string().regex(/^[A-Za-z0-9_-]{43,}$/).refine((value) => {
    try { return Buffer.from(value, "base64url").length >= 32; } catch { return false; }
  }),
  AUTH_TRUSTED_ORIGIN: httpOrigin,
  AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: z.enum(["true", "false"]).default("false"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export type ApiEnvironment = z.infer<typeof environment>;
export const postgresEnvironment = environment.pick({
  POSTGRES_HOST: true, POSTGRES_PORT: true, POSTGRES_DB: true,
  POSTGRES_USER: true, POSTGRES_PASSWORD: true,
});
export const redisEnvironment = environment.pick({
  REDIS_HOST: true, REDIS_PORT: true, REDIS_PASSWORD: true,
});

export function parseEnvironment(input: Record<string, string | number | undefined>) {
  return environment.refine(config => config.AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING === "false" ||
    input.NODE_ENV === "development" || input.NODE_ENV === "test", {
    path: ["AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING"],
    message: "Manual invitation provisioning requires an explicit development or test environment.",
  }).safeParse(input);
}
