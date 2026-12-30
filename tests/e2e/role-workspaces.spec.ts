import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

async function login(page: Page, email: string) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}
async function logout(page: Page) {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
}

test("organization roles get distinct workspaces and switching follows the active membership", async ({ page }, testInfo) => {
  await login(page, "workflow-owner@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Organization administration", { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "owner workspace actions" }).getByRole("link", { name: "Project administration", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "New project", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization audit history", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await logout(page);

  await login(page, "shared@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Project manager workspace", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("link", { name: /Fixture cobalt project/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Delivery overview" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("manager-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("manager-mobile.png") });
  await page.getByLabel("Current organization").selectOption({ label: "Fixture willow · member" });
  await expect(page.getByText("My work", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await logout(page);

  await login(page, "assigned@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByRole("link", { name: /Fixture cobalt project/ })).toBeVisible();
  const assignmentTitle = "Assigned workspace task";
  const assigned = page.getByRole("region", { name: "Assigned tasks" });
  await expect(assigned.getByRole("link", { name: assignmentTitle, exact: true })).toBeVisible();
  await assigned.getByRole("combobox", { name: "Status", exact: true }).selectOption("DONE");
  await expect(assigned.getByText("No assigned tasks match these filters.")).toBeVisible();
  await assigned.getByRole("combobox", { name: "Status", exact: true }).selectOption("");
  await assigned.getByLabel("Search by title").fill("Assigned");
  await expect(assigned.getByRole("link", { name: assignmentTitle, exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("member-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("member-desktop.png") });
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "My tasks" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  const assignment = page.getByRole("link", { name: assignmentTitle, exact: true });
  await expect(assignment).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("my-tasks-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await assignment.click();
  await expect(page.getByRole("heading", { name: assignmentTitle, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit task" }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("IN_PROGRESS");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Task saved.")).toBeVisible();
  await page.goto("/api/workspace");
  await page.getByRole("link", { name: /Fixture cobalt project/ }).click();
  await page.getByRole("region", { name: "Tasks", exact: true }).locator("summary").click();
  await expect(page.getByLabel("Filter tasks by assignee")).toHaveValue(/.+/);
  await expect(page.getByRole("link", { name: assignmentTitle, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "New task" })).toHaveCount(0);
  await logout(page);

  await login(page, "work-directory-auditor@example.test");
  await page.goto("/api/workspace");
  await expect(page.getByText("Auditor workspace", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Organization audit history", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Organization management", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Read-only projects" }).getByRole("link", { name: /Project work directory/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Review project history/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("auditor-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("auditor-mobile.png") });
  await logout(page);
});

test("platform flag opens a separate dashboard and tenant entry follows independent membership", async ({ page }, testInfo) => {
  await login(page, "platform-admin@example.test");
  await expect(page.getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name: "Platform administration", exact: true })).toBeVisible();
  await page.goto("/api/workspace/platform");
  await expect(page.getByRole("heading", { name: "Platform administrator dashboard" })).toBeVisible();
  await expect(page.getByText("Organization data requires separate memberships and project grants.")).toBeVisible();
  await expect(page.getByText("No organization memberships are available for this account.")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("platform-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("platform-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 900 });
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
