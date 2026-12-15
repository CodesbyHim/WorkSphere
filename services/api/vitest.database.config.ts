import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.integration.ts"],
    exclude: [...configDefaults.exclude,
      ...(process.env.TEST_SUPABASE_INTEGRATION === "1" ? [] : ["tests/attachments-supabase.integration.ts"])],
  },
});
