import { test, expect } from "./test-fixtures.js";
import type { Page } from "@playwright/test";

const origin = "http://127.0.0.1:3400";
test.use({ trace: "off", screenshot: "off" });
async function signInAsOwner(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("cobalt-owner@example.test");
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/api\/workspace/);
}

test("dispatches one real invitation and reconciles its sanitized delivery status", async ({ page }) => {
  test.setTimeout(240_000);
  const recipient = process.env.RESEND_TEST_RECIPIENT?.trim().toLowerCase();
  if (!recipient) throw new Error("Hosted invitation recipient is required.");
  await signInAsOwner(page);
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "ws_csrf")?.value;
  expect(csrf).toBeTruthy();
  const created = await page.request.post("/api/v1/organizations", {
    data: { name: `Hosted delivery verification ${Date.now()}` },
    headers: { Origin: origin, "X-CSRF-Token": csrf! },
  });
  expect(created.status()).toBe(201);
  const { organization } = await created.json() as { organization: { id: string } };
  await page.goto(`/api/workspace/organizations/${organization.id}`);
  await page.getByRole("link", { name: "Invitations", exact: true }).click();
  await page.getByLabel("Recipient email").fill(recipient);
  await page.getByRole("combobox", { name: "Role" }).selectOption("member");
  await page.getByRole("button", { name: "Create invitation" }).click();

  const directoryUrl = `/api/v1/organizations/${organization.id}/invitations?limit=50`;
  const status = async () => page.evaluate(async ({ path, email }) => {
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) return "request_failed";
    const result = await response.json() as { data?: Array<{ normalizedEmail?: string; emailDeliveryStatus?: string | null }> };
    return result.data?.find(row => row.normalizedEmail === email)?.emailDeliveryStatus ?? "missing";
  }, { path: directoryUrl, email: recipient });
  await expect.poll(status, { timeout: 180_000, intervals: [1000, 2000, 5000] }).toBe("delivered");

  const directory = await page.evaluate(async path => {
    const response = await fetch(path, { cache: "no-store" });
    return await response.json() as { data: Array<Record<string, unknown>> };
  }, directoryUrl);
  const entry = directory.data.find(row => row.normalizedEmail === recipient);
  expect(entry?.emailDeliveryStatus).toBe("delivered");
  expect(JSON.stringify(entry)).not.toMatch(/token|secret|providerMessageId|errorCode|internalError/i);
  expect(entry).not.toHaveProperty("emailDeliveries");
});
