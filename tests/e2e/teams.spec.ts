import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

test.use({ trace: "off", screenshot: "off" });

const id = (number: number) => `00000000-013b-4000-8000-${String(number).padStart(12, "0")}`;
const org = `/api/workspace/organizations/${id(4)}`;
const server = `/api/v1/organizations/${id(4)}`;

async function login(page: Page, username: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}

test("a workspace owner creates and renames a team, manages a later-page candidate, and updates a reader's roster", async ({ page, browser }) => {
  const context = await browser.newContext();
  try {
    const reader = await context.newPage();
    await login(reader, "willow-owner");
    await reader.goto(`${org}/teams`);
    await expect(reader.getByRole("heading", { name: "Teams" })).toBeVisible();
    await expect(reader.getByRole("button", { name: "Create team" })).toHaveCount(0);

    await login(page, "cobalt-owner");
    // Keep the mobile check independent of organizations created by other journeys.
    const longOrganizationName = "Regional Dispatch and Service Operations Workspace";
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === "ws_csrf")?.value;
    if (!csrf) throw new Error("Fixture owner session required.");
    const created = await page.request.post("/api/v1/organizations", {
      data: { name: longOrganizationName },
      headers: { Origin: new URL(page.url()).origin, "X-CSRF-Token": csrf },
    });
    expect(created.status()).toBe(201);
    await page.goto(org);
    await page.getByRole("link", { name: "Teams", exact: true }).click();
    await page.getByRole("button", { name: "Create team" }).click();
    await page.getByRole("button", { name: "Create team" }).click();
    await expect(page.getByText("Enter a team name.")).toBeVisible();
    await page.getByLabel("Team name", { exact: true }).fill("Browser operations");
    await page.getByRole("button", { name: "Create team" }).click();
    await page.getByRole("link", { name: "Browser operations" }).click();
    await expect(page.getByRole("heading", { name: "Browser operations" })).toBeVisible();

    const stream = reader.waitForResponse(response => response.url().endsWith(`${server}/events`) && response.ok());
    await reader.goto(page.url());
    await stream;
    await expect(reader.getByText("This team has no members.")).toBeVisible();
    await expect(reader.getByRole("button", { name: "Rename team" })).toHaveCount(0);
    await expect(reader.getByRole("button", { name: "Add team member" })).toHaveCount(0);
    await page.getByRole("button", { name: "Rename team" }).click();
    await page.getByLabel("Team name", { exact: true }).fill("Browser operations renamed");
    await page.getByRole("button", { name: "Save team name" }).click();
    await expect(reader.getByRole("heading", { name: "Browser operations renamed" })).toBeVisible();

    await page.getByRole("button", { name: "Add team member" }).click();
    const selector = page.getByRole("region", { name: "Add team member" });
    await expect(selector.getByRole("button", { name: "Next" })).toBeEnabled();
    await expect(selector.getByRole("button", { name: "Add Later candidate" })).toHaveCount(0);
    await selector.getByRole("button", { name: "Next" }).click();
    await selector.getByRole("button", { name: "Add Later candidate" }).click();
    await expect(reader.getByText("Later candidate", { exact: true })).toBeVisible();
    await expect(reader.getByRole("button", { name: "Remove Later candidate" })).toHaveCount(0);
    await page.getByRole("button", { name: "Remove Later candidate" }).click();
    const dialog = page.getByRole("dialog", { name: "Remove team member" });
    await expect(dialog).toContainText("Remove Later candidate from Browser operations renamed?");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Remove Later candidate" })).toBeFocused();
    await page.getByRole("button", { name: "Remove Later candidate" }).click();
    await dialog.getByRole("button", { name: "Confirm removal" }).click();
    await expect(reader.getByText("This team has no members.")).toBeVisible();
    await page.getByRole("link", { name: "Back to teams" }).click();
    await page.getByRole("searchbox", { name: "Search team names" }).fill("operations renamed");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Browser operations renamed" })).toContainText("0 members");
    await expect(page.getByRole("link", { name: "Permissions roster" })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("link", { name: "Browser operations renamed" })).toBeVisible();
    const organizationPicker = page.getByRole("combobox", { name: "Current organization" });
    await expect(organizationPicker.locator("option", { hasText: longOrganizationName })).toHaveCount(1);
    await expect(organizationPicker).toHaveValue(id(4));
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await context.close(); }
});

test("ownership transfer closes roster administration and organization removal clears the open team view", async ({ page, context, browser }) => {
  await login(page, "transfer-owner");
  await page.goto(`${org}/members`);
  const tab = await context.newPage();
  const stream = tab.waitForResponse(response => response.url().endsWith(`${server}/events`), { timeout: 10_000 });
  await tab.goto(`${org}/teams/${id(43)}`);
  await tab.bringToFront();
  expect((await stream).status()).toBe(200);
  await tab.getByRole("button", { name: "Add team member" }).click();
  const picker = tab.getByRole("region", { name: "Add team member" });
  await expect(picker.getByRole("button", { name: "Add willow-owner" })).toBeVisible();
  await page.getByRole("button", { name: "Transfer ownership to willow-owner" }).click();
  const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
  await dialog.getByLabel("Current password").fill(process.env.E2E_PASSWORD!);
  await dialog.getByRole("button", { name: "Confirm ownership transfer" }).click();
  await tab.bringToFront();
  await expect(tab.getByLabel("Current organization").locator("option:checked")).toHaveText("Team workspace · manager");
  await expect(picker).toHaveCount(0);
  await expect(tab.getByRole("button", { name: "Rename team" })).toHaveCount(0);
  await expect(tab.getByRole("heading", { name: "Permissions roster" })).toBeVisible();

  const successor = await browser.newContext();
  try {
    const newOwner = await successor.newPage();
    await login(newOwner, "willow-owner");
    await newOwner.goto(`${org}/members`);
    await newOwner.getByRole("button", { name: "Remove Transfer owner" }).click();
    await newOwner.getByRole("button", { name: "Confirm removal" }).click();
    await tab.bringToFront();
    await expect(tab.getByText("This organization is no longer available.")).toBeVisible();
    await expect(tab.getByRole("heading", { name: "Permissions roster" })).toHaveCount(0);
  } finally { await successor.close(); }
});
