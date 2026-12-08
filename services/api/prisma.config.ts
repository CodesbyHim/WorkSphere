import { defineConfig } from "prisma/config";
import { localDatabase } from "./prisma/targets.js";

const url = process.env.MIGRATION_DATABASE_URL || undefined;
const shadow = process.env.SHADOW_DATABASE_URL || undefined;
if (shadow || (process.argv.includes("migrate") && process.argv.includes("dev"))) {
  localDatabase(url, ["worksphere_verify"]);
  localDatabase(shadow, ["worksphere_shadow"]);
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations", seed: "tsx prisma/seed.ts" },
  datasource: { url, shadowDatabaseUrl: shadow },
});
