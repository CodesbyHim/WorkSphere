import { expect, test } from "./test-fixtures.js";

const id = (number: number) => `00000000-013b-4000-8000-${String(number).padStart(12, "0")}`;
const organization = `/api/workspace/organizations/${id(1)}`;
const project = `${organization}/projects/${id(61)}`;

async function login(page: import("@playwright/test").Page) {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("Isolated browser fixture password required");
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("cobalt-owner@example.test");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}

async function expectNoHorizontalOverflow(page: import("@playwright/test").Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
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
  const dashboardRequests: string[] = [];
  const recordDashboard = (request: import("@playwright/test").Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path.startsWith("/api/v1/organizations/")) dashboardRequests.push(path);
  };
  page.on("request", recordDashboard);
  await login(page);
  await expect(page).toHaveURL(/\/api\/workspace$/);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await expect(navigation).toBeVisible();
  await expect(page.getByRole("link", { name: /Fixture cobalt project/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Project overview" })).toBeVisible();
  page.off("request", recordDashboard);
  expect(dashboardRequests.filter(path => path.endsWith("/projects")).length).toBeLessThanOrEqual(2);
  expect(dashboardRequests.some(path => path.endsWith("/dashboard"))).toBe(true);
  expect(dashboardRequests.some(path => path.includes("/projects/"))).toBe(false);
  await expect(navigation.getByRole("link", { name: "Workspace", exact: true })).toHaveAttribute("aria-current", "page");
  const search = page.getByRole("searchbox", { name: "Search listed projects" });
  await search.fill("FIXTURE-1");
  await expect(page.getByRole("region", { name: "Authorized projects" }).getByRole("link", { name: /Analytics journey/ })).toHaveCount(0);
  await search.fill("empty directory result");
  await expect(page.getByText("No listed projects match your search.")).toBeVisible();
  await search.clear();
  await search.blur();

  for (const [width, height, screenshot] of [
    [1440, 900, "workspace-wide.png"],
    [1280, 900, "workspace-desktop.png"],
    [768, 1024, "workspace-tablet.png"],
    [390, 844, "workspace-mobile.png"],
    [320, 740, "workspace-compact-mobile.png"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(screenshot), fullPage: true });
  }

  await page.goto("/api/workspace");
  await expect(page.getByRole("link", { name: /Fixture cobalt project/ })).toBeVisible();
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

  await page.goto(project);
  await expect(page.getByRole("heading", { name: "Fixture cobalt project", exact: true })).toBeVisible();
  await menu.click();
  await expect(navigation.getByRole("link", { name: "Projects", exact: true })).toHaveAttribute("aria-current", "location");
  await page.getByRole("button", { name: "Close main navigation" }).click();
  await expectNoHorizontalOverflow(page);
  const tasks = page.getByRole("region", { name: "Tasks", exact: true });
  await expect(tasks.getByRole("link", { name: "Fixture cobalt task", exact: true })).toBeVisible();
  await expect(tasks.getByLabel("Filter tasks by status")).toBeHidden();
  const filters = tasks.locator("summary");
  await filters.focus();
  await page.keyboard.press("Enter");
  await expect(tasks.getByLabel("Filter tasks by status")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("project-filters-320.png") });
  await page.keyboard.press("Enter");
  await expect(tasks.getByLabel("Filter tasks by status")).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("project-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("project-desktop.png"), fullPage: true });

  await page.goto(`${project}/tasks/${id(81)}`);
  await expect(page.getByRole("heading", { name: "Fixture cobalt task", exact: true })).toBeVisible();
  await expectRegionLoaded(page, "Comments", "No comments yet.");
  const attachments = page.getByRole("region", { name: "Attachments" });
  await expect(attachments.getByRole("alert")).toHaveText("Attachment storage is temporarily unavailable.");
  await expect(attachments.getByRole("button", { name: "Retry attachments" })).toBeVisible();
  await expect(page.getByText("Task created · Version 1", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("task-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("task-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("task-editor-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel editing" }).click();
  await expect(page.getByRole("button", { name: "Edit task" })).toBeFocused();

  await page.goto(`${organization}/project-administration`);
  await expect(page.getByRole("heading", { name: "Project administration", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Access recovery fixture" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("project-administration-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("project-administration-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });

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

  const account = page.getByRole("button", { name: "Account menu" });
  await page.setViewportSize({ width: 320, height: 740 });
  await account.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("cobalt-owner@example.test", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("account-menu-320.png") });
  await page.keyboard.press("Escape");
  await expect(account).toBeFocused();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeHidden();
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await account.evaluate(button => Number.parseFloat(getComputedStyle(button).transitionDuration))).toBeLessThan(0.001);
  await page.emulateMedia({ reducedMotion: null });

  await account.click();
  await page.getByRole("banner").getByRole("link", { name: "Account settings" }).click();
  await expect(page.getByRole("textbox", { name: "Primary email" })).toHaveAttribute("readonly", "");
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("account-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("account-desktop.png"), fullPage: true });

  await page.goto(`${organization}/members`);
  const members = page.getByRole("table");
  await expect(members.getByRole("button", { name: "Transfer ownership to shared" })).toBeVisible();
  const shortValues = members.locator('[data-column="Role"] .capitalize, time, .workspace-badge, button');
  const splitWords = await shortValues.evaluateAll(nodes => nodes.filter(node => {
    const range = document.createRange(); range.selectNodeContents(node);
    return new Set(Array.from(range.getClientRects()).filter(rect => rect.width).map(rect => Math.round(rect.top))).size > 1 && !node.children.length;
  }).map(node => node.textContent));
  expect(splitWords).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("members-desktop.png") });
  await page.setViewportSize({ width: 320, height: 740 });
  await expectNoHorizontalOverflow(page);
  const firstAction = members.getByRole("button", { name: "Transfer ownership to shared" });
  await firstAction.click();
  const confirmation = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(confirmation).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("ownership-dialog-320.png") });
  await page.keyboard.press("Escape");
  await expect(firstAction).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("members-mobile.png") });

  await page.goto(`${organization}/settings`);
  await expect(page.getByRole("textbox", { name: "Organization name" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("organization-settings-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("organization-settings-desktop.png") });

  await page.goto(`${project}/milestones/${id(71)}`);
  await expect(page.getByRole("heading", { name: "Fixture cobalt milestone", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Milestone tasks" }).getByRole("link", { name: "Fixture cobalt task", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("milestone-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("milestone-mobile.png") });
});
