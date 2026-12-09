import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { parseEnv } from "node:util";

// Read only the frontend setting from the shared root file.
const rootEnvironment = new URL("../../.env", import.meta.url);
if (process.env.CORE_API_BASE_URL === undefined && existsSync(rootEnvironment)) {
  const { CORE_API_BASE_URL } = parseEnv(readFileSync(rootEnvironment, "utf8"));
  if (CORE_API_BASE_URL !== undefined) process.env.CORE_API_BASE_URL = CORE_API_BASE_URL;
}

/** @type {import("next").NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  ...(process.env.WEB_STANDALONE === "1" && {
    output: "standalone",
    outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)),
  }),
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
};

export default nextConfig;
