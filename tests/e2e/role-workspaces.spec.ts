import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

async function login(page: Page, email: string) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}
async function logout(page: Page) {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
}

test("organization roles get distinct workspaces and switching follows the active membership", async ({ page }) => {
  await login(page, "workflow-owner@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Organization administration", { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "owner workspace actions" }).getByRole("link", { name: "Project administration", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "owner workspace actions" }).getByRole("link", { name: "Create a project", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization audit history", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await logout(page);

  await login(page, "shared@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Project manager workspace", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await page.getByLabel("Current organization").selectOption({ label: "Fixture willow · member" });
  await expect(page.getByText("My work", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await logout(page);

  await login(page, "assigned@example.test");
  await page.goto("/api/workspace");
  await page.getByRole("link", { name: /Fixture cobalt project/ }).click();
  await expect(page.getByLabel("Filter tasks by assignee")).toHaveValue(/.+/);
  await expect(page.getByRole("link", { name: "Assigned task", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "New task" })).toHaveCount(0);
  await logout(page);

  await login(page, "auditor@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Auditor workspace", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization audit history", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await logout(page);
});

test("platform flag opens a separate dashboard and tenant entry follows independent membership", async ({ page }) => {
  await login(page, "platform-admin@example.test");
  await expect(page.getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name: "Platform administration", exact: true })).toBeVisible();
  await page.goto("/api/workspace/platform");
  await expect(page.getByRole("heading", { name: "Platform administrator dashboard" })).toBeVisible();
  await expect(page.getByText(/does not grant access to organization data/)).toBeVisible();
  await expect(page.getByText("No organization memberships are available for this account.")).toBeVisible();
  await logout(page);

  await login(page, "platform-member@example.test");
  await page.goto("/api/workspace/platform");
  await expect(page.getByRole("heading", { name: "Platform administrator dashboard" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open authorized workspace" })).toHaveCount(1);
  await page.getByRole("link", { name: "Open authorized workspace" }).click();
  await page.goto("/api/workspace");
  await expect(page.getByText("My work", { exact: true })).toBeVisible();
  await expect(page.getByText("No authorized projects are available in this organization.")).toBeVisible();
  await logout(page);

  await login(page, "shared@example.test");
  await expect(page.getByRole("link", { name: "Platform administration", exact: true })).toHaveCount(0);
  await page.goto("/api/workspace/platform");
  await expect(page).toHaveURL(/\/api\/workspace$/);
});
