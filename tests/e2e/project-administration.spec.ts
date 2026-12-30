import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

test.use({ trace: "off", screenshot: "off" });
const orgId = "00000000-013b-4000-8000-000000000001";
const projectId = "00000000-013b-4000-8000-000000000850";
const org = `/api/workspace/organizations/${orgId}`;
async function login(page: Page, name: string) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}
test("owner discovers inaccessible projects and explicitly recovers ordinary access with an audited grant on mobile", async ({ page }) => {
  await login(page, "workflow-owner");
  const denied = await page.request.get(`/api/v1/organizations/${orgId}/projects/${projectId}`);
  expect(denied.status()).toBe(404);
  await page.goto(org);
  await expect(page.getByRole("link", { name: /Access recovery fixture/ })).toHaveCount(0);
  await page.getByRole("link", { name: "Project administration", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Access recovery fixture", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Grant myself access to Archived recovery fixture" })).toHaveCount(0);
  await page.getByRole("button", { name: "Grant myself access to Access recovery fixture", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Grant yourself project access?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/This grants your current organization membership access/)).toBeVisible();
  expect((await page.request.get(`/api/v1/organizations/${orgId}/projects/${projectId}`)).status()).toBe(404);
  await dialog.getByRole("button", { name: "Confirm personal access grant" }).click();
  await expect(page.getByText("Personal project access confirmed. You can now open the project.")).toBeVisible();
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Access recovery fixture", exact: true }) });
  await expect(row.getByText(/Personal access granted/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await row.getByRole("link", { name: "Open project" }).click();
  await expect(page.getByRole("heading", { name: "Access recovery fixture", exact: true })).toBeVisible();
  await page.goto(org);
  await expect(page.getByRole("link", { name: /Access recovery fixture/ })).toBeVisible();
  await page.getByRole("button", { name: "Open main navigation" }).click();
  await page.getByRole("link", { name: "Audit history", exact: true }).click();
  await page.getByLabel("Filter by event type").selectOption("project.access_granted");
  await expect(page.getByRole("heading", { name: "Project access granted" }).first()).toBeVisible();
  await expect(page.getByText(projectId, { exact: false }).first()).toBeVisible();
});
test("non-owners and platform flag alone have no project administration navigation or direct access", async ({ browser }) => {
  for (const name of ["shared", "assigned", "auditor", "platform-admin"]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await login(page, name);
      await page.goto(org);
      await page.getByRole("button", { name: "Account menu" }).click();
      await expect(page.getByText(`${name}@example.test`, { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      if (name === "platform-admin") {
        await expect(page.getByText("This organization is no longer available.")).toBeVisible();
      } else {
        const role = name === "shared" ? "manager" : name === "assigned" ? "member" : "auditor";
        await expect(page.getByLabel("Current organization").locator("option:checked")).toHaveText(`Fixture cobalt · ${role}`);
      }
      await expect(page.getByRole("link", { name: "Project administration", exact: true })).toHaveCount(0);
      const response = await page.request.get(`/api/v1/organizations/${orgId}/projects/administration`);
      expect([403, 404]).toContain(response.status());
      await page.goto(`${org}/project-administration`);
      if (name === "platform-admin") await expect(page.getByText("This organization is no longer available.")).toBeVisible();
      else await expect(page.getByText("Organization administration is available to current owners.")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Project administration", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Grant myself access/ })).toHaveCount(0);
    } finally { await context.close(); }
  }
});

test("owner demotion withdraws an open project administration directory and its navigation", async ({ page, context }) => {
  await login(page, "transfer-owner");
  const admin = "/api/workspace/organizations/00000000-013b-4000-8000-000000000006";
  await page.goto(`${admin}/members`);
  const directory = await context.newPage();
  try {
    await directory.goto(`${admin}/project-administration`);
    await expect(directory.getByRole("heading", { name: "Project administration", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Transfer ownership to cobalt-owner" }).click();
    const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
    await dialog.getByLabel("Current password").fill(process.env.E2E_PASSWORD!);
    await dialog.getByRole("button", { name: "Confirm ownership transfer" }).click();
    await expect(page.getByText("Ownership transferred to cobalt-owner. Your role is now manager.")).toBeVisible();
    await expect(directory.getByText("Organization administration is available to current owners.")).toBeVisible();
    await expect(directory.getByRole("link", { name: "Project administration", exact: true })).toHaveCount(0);
  } finally { await directory.close(); }
});
