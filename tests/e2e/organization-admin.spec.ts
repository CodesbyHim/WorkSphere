import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

// Keep credentials out of Playwright artifacts for administration journeys.
test.use({ trace: "off", screenshot: "off" });

const workspace = "/api/workspace";
const adminId = "00000000-013b-4000-8000-000000000003";
const cobaltId = "00000000-013b-4000-8000-000000000001";
const admin = `${workspace}/organizations/${adminId}`;

async function login(page: Page, username: string) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required.");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}

test("a user without memberships creates an organization and recovers from a settings conflict", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, "platform-admin");
  await expect(page.getByText("You do not currently belong to an organization.")).toBeVisible();
  await page.getByRole("link", { name: "Create your first organization" }).click();
  await page.getByRole("button", { name: "Create organization" }).click();
  const name = page.getByLabel("Organization name", { exact: true });
  await expect(name).toBeFocused();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Enter an organization name.");
  await name.fill("First Browser Workspace");
  await page.evaluate(() => { Reflect.set(window, "creationNavigationMarker", true); });
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { name: "First Browser Workspace", exact: true })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "creationNavigationMarker"))).toBe(true);
  await expect(page.getByLabel("Current organization")).toHaveValue(new URL(page.url()).pathname.split("/").at(-1)!);
  await page.getByRole("button", { name: "Open main navigation" }).click();
  await page.getByRole("link", { name: "Organization management" }).click();
  await expect(page.getByRole("heading", { name: "Organization settings" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await name.fill("Renamed Browser Workspace");
  const slug = page.getByLabel("Organization slug");
  await slug.fill("cobalt");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("That slug is already in use. Choose a different slug.");
  await expect(name).toHaveValue("Renamed Browser Workspace");
  await slug.fill("Renamed Browser Workspace");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Organization settings saved.")).toBeVisible();
  await expect(slug).toHaveValue("renamed-browser-workspace");
  await expect(page.getByLabel("Current organization").locator("option:checked")).toHaveText("Renamed Browser Workspace · owner");
});

test("administration navigation respects a dirty draft and owners can filter, change roles and remove memberships", async ({ page, browser }) => {
  const viewerContext = await browser.newContext();
  try {
    const viewer = await viewerContext.newPage();
    await login(viewer, "auditor");
    await viewer.goto(admin);
    await expect(viewer.getByRole("heading", { name: "Administration fixture" })).toBeVisible();
    const membershipStream = viewer.waitForResponse(response => response.url().endsWith(`/organizations/${adminId}/events`) && response.ok());
    await viewer.reload();
    await membershipStream;
    await page.bringToFront();
    await login(page, "cobalt-owner");
    const task = `${workspace}/organizations/${cobaltId}/projects/00000000-013b-4000-8000-000000000061/tasks/00000000-013b-4000-8000-000000000081`;
    await page.goto(task);
    await page.getByRole("button", { name: "Edit task" }).click();
    const description = page.getByRole("textbox", { name: "Description" });
    await description.fill("Keep this unsaved task draft");
    page.once("dialog", dialog => { void dialog.dismiss(); });
    await page.getByRole("link", { name: "Create an organization" }).click();
    await expect(page).toHaveURL(new RegExp(`${task}$`));
    await expect(description).toHaveValue("Keep this unsaved task draft");
    page.once("dialog", dialog => { void dialog.accept(); });
    await page.getByLabel("Current organization").selectOption(adminId);
    await expect(page).toHaveURL(new RegExp(`${admin}$`));
    await expect(page.getByLabel("Current organization")).toHaveValue(adminId);
    await page.getByRole("link", { name: "Members", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Organization members" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByRole("main").getByText("Administration fixture", { exact: true })).toBeVisible();
    await page.getByRole("searchbox").fill("AUDITOR@EXAMPLE.TEST");
    await page.getByRole("combobox", { name: "Role", exact: true }).selectOption("auditor");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByRole("row", { name: /auditor@example.test/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /shared@example.test/ })).toHaveCount(0);
    const change = page.getByRole("button", { name: "Change role for auditor" });
    await change.click();
    const roleDialog = page.getByRole("dialog", { name: "Change member role" });
    await expect(roleDialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(change).toBeFocused();
    await change.click();
    await roleDialog.getByLabel("New role").selectOption("member");
    await roleDialog.getByRole("button", { name: "Confirm role change" }).click();
    await expect(page.getByText("auditor’s role changed to member.")).toBeVisible();
    await expect(page.getByText("No members match these filters.")).toBeVisible();
    await page.getByRole("combobox", { name: "Role", exact: true }).selectOption("member");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByRole("button", { name: "Remove auditor" }).click();
    const removal = page.getByRole("dialog", { name: "Remove member" });
    await expect(removal.getByText(/project grants.*team rosters.*open-task assignments/)).toBeVisible();
    await removal.getByRole("button", { name: "Confirm removal" }).click();
    await expect(page.getByText("auditor was removed from the organization.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Organization members" })).toBeFocused();
    expect((await viewer.request.get(`/api/v1/organizations/${cobaltId}`)).status()).toBe(200);
    expect((await viewer.request.get(`/api/v1/organizations/${adminId}`)).status()).toBe(404);
    await viewer.bringToFront();
    await expect(viewer.getByText("This organization is no longer available.")).toBeVisible();
    await expect(viewer.getByRole("heading", { name: "Administration fixture" })).toHaveCount(0);
    await expect(viewer.getByLabel("Current organization").locator("option", { hasText: "Administration fixture" })).toHaveCount(0);
  } finally { await viewerContext.close(); }
});

test("ownership transfer checks the current password and reconciles an open owner tab", async ({ page, context }) => {
  // This two-tab journey exercises one account across both tabs and uses its own real limiter budget.
  await login(page, "transfer-owner");
  await page.goto(`${admin}/members`);
  const otherTab = await context.newPage();
  const stream = otherTab.waitForResponse(response => response.url().endsWith(`/organizations/${adminId}/events`), { timeout: 10_000 });
  await otherTab.goto(`${admin}/invitations`);
  await otherTab.bringToFront();
  expect((await stream).status()).toBe(200);
  await otherTab.setViewportSize({ width: 390, height: 844 });
  await otherTab.getByLabel("Recipient email").fill("ownership-loss-invitation@example.test");
  await otherTab.getByRole("button", { name: "Create invitation" }).click();
  await expect(otherTab.getByRole("row", { name: /ownership-loss-invitation@example.test/ })).toBeVisible();
  await expect(otherTab.getByRole("button", { name: "Copy invitation link" })).toBeVisible();
  expect(await otherTab.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Transfer ownership to willow-owner" }).click();
  const confirmation = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(confirmation.getByText(/your role will change to manager/)).toBeVisible();
  const password = confirmation.getByLabel("Current password");
  await password.fill("incorrect-synthetic-password");
  await confirmation.getByRole("button", { name: "Confirm ownership transfer" }).click();
  await expect(confirmation.getByRole("alert")).toContainText("Could not verify your credentials.");
  await password.fill(process.env.E2E_PASSWORD!);
  await confirmation.getByRole("button", { name: "Confirm ownership transfer" }).click();
  await expect(page.getByText("Ownership transferred to willow-owner. Your role is now manager.")).toBeVisible();
  await otherTab.bringToFront();
  await expect(otherTab.getByRole("row", { name: /ownership-loss-invitation@example.test/ })).toHaveCount(0);
  await expect(otherTab.getByRole("button", { name: "Copy invitation link" })).toHaveCount(0);
  await expect(otherTab.getByRole("link", { name: "Invitations", exact: true })).toHaveCount(0);
  await expect(otherTab.getByRole("link", { name: "Members", exact: true })).toHaveCount(0);
  await expect(otherTab.getByLabel("Current organization").locator("option:checked")).toHaveText("Administration fixture · manager");
});
