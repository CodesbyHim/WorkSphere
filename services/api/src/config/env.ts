import { z } from "zod";

const environment = z.object({
  API_HOST: z.union([z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  API_PORT: z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535))
    .default(4000),
});

export function parseEnvironment(input: NodeJS.ProcessEnv) {
  return environment.safeParse(input);
}
