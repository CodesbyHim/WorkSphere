import { expect, test } from "./test-fixtures.js";

const id = (number: number) => `00000000-013b-4000-8000-${String(number).padStart(12, "0")}`;
const organization = `/api/workspace/organizations/${id(1)}`;

async function login(page: import("@playwright/test").Page) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("cobalt-owner@example.test");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

async function expectNoHorizontalOverflow(page: import("@playwright/test").Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

async function expectRegionLoaded(page: import("@playwright/test").Page, name: string, emptyState: string) {
  const region = page.getByRole("region", { name });
  await expect.poll(async () => {
    const loading = await region.getByText(/^Loading/).count();
    const rows = await region.locator("li").count();
    const empty = await region.getByText(emptyState, { exact: true }).count();
    return loading === 0 && (rows > 0 || empty > 0);
  }).toBe(true);
}

test("workspace navigation, task detail, administration and notifications work at representative sizes", async ({ page }, testInfo) => {
  await login(page);
  await page.goto("/api/workspace");
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await expect(navigation).toBeVisible();
  await expect(page.getByRole("link", { name: /Fixture cobalt project/ })).toBeVisible();
  await expect(navigation.getByRole("link", { name: "Workspace", exact: true })).toHaveAttribute("aria-current", "page");

  for (const [width, height, screenshot] of [
    [1280, 900, "workspace-desktop.png"],
    [768, 1024, "workspace-tablet.png"],
    [390, 844, "workspace-mobile.png"],
    [320, 740, "workspace-compact-mobile.png"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expectNoHorizontalOverflow(page);
    if (screenshot !== "workspace-compact-mobile.png") {
      await page.screenshot({ path: testInfo.outputPath(screenshot), fullPage: true });
    }
  }

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();

  const menu = page.getByRole("button", { name: "Open main navigation" });
  await expect(menu).toBeVisible();
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Close main navigation" })).toHaveAttribute("aria-expanded", "true");
  const projects = navigation.getByRole("link", { name: "Projects", exact: true });
  await projects.focus();
  await expect.poll(() => projects.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await expect(navigation).toBeHidden();
  await page.keyboard.press("Enter");
  await projects.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  await page.goto(`${organization}/projects/${id(61)}`);
  await expect(page.getByRole("heading", { name: "Fixture cobalt project", exact: true })).toBeVisible();
  await menu.click();
  await expect(navigation.getByRole("link", { name: "Projects", exact: true })).toHaveAttribute("aria-current", "location");
  await page.getByRole("button", { name: "Close main navigation" }).click();
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("project-mobile.png"), fullPage: true });

  await page.goto(`${organization}/projects/${id(61)}/tasks/${id(81)}`);
  await expect(page.getByRole("heading", { name: "Fixture cobalt task", exact: true })).toBeVisible();
  await expectRegionLoaded(page, "Comments", "No comments yet.");
  const attachments = page.getByRole("region", { name: "Attachments" });
  await expect(attachments.getByRole("alert")).toHaveText("Could not load attachments.");
  await expect(attachments.getByRole("button", { name: "Retry attachments" })).toBeVisible();
  await expect(page.getByText("task.created · Version 1", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("task-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();

  await page.goto(`${organization}/project-administration`);
  await expect(page.getByRole("heading", { name: "Project administration", exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("project-administration-mobile.png"), fullPage: true });

  const notifications = page.getByRole("button", { name: /^Notifications/ });
  await notifications.click();
  const inbox = page.getByRole("dialog", { name: "Notifications" });
  await expect(inbox).toBeVisible();
  await expect(inbox).toHaveAttribute("aria-modal", "false");
  await expect(inbox).toHaveAttribute("aria-busy", "false");
  await expect(inbox.getByRole("button", { name: "Close notifications" })).toBeFocused();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("notifications-mobile.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();
  await expect(notifications).toBeFocused();
});
