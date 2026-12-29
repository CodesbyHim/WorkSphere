import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e", testMatch: "*.spec.ts", workers: 1, retries: 0,
  outputDir: "./test-results/playwright",
  testIgnore: [
    ...(process.env.E2E_BROWSER_INTEGRATIONS === "1" ? [] : ["integrations.spec.ts"]),
    ...(process.env.E2E_HOSTED_INVITATION === "1" ? [] : ["hosted-invitation.spec.ts"]),
    ...(process.env.E2E_REGISTRATION === "1" ? [] : ["registration.spec.ts"]),
    ...(process.env.E2E_PASSWORD_RECOVERY === "1" ? [] : ["password-recovery.spec.ts"]),
    ...(process.env.E2E_ACCOUNT_EMAIL_VERIFICATION === "1" ? [] : ["account-email-verification.spec.ts"]),
  ],
  timeout: 60_000, expect: { timeout: 10_000 }, reporter: "list",
  use: { baseURL: "http://127.0.0.1:3400", browserName: "chromium",
    channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : "chromium"),
    viewport: { width: 1280, height: 900 },
    trace: process.env.E2E_CAPTURE_TRACE === "1" ? "on" : "retain-on-failure",
    screenshot: "only-on-failure", video: "off" },
});
