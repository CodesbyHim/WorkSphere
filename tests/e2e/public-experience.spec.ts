import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function fitsViewport(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test("public home respects disabled registration and supports responsive navigation and the product preview", async ({ page }, testInfo) => {
  const requests = new Set<string>();
  page.on("request", request => requests.add(new URL(request.url()).origin));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: /Everything connected.*Work moves forward/i })).toBeVisible();
  await expect(page.getByRole("link", { name: "Get started", exact: true })).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }).first()).toHaveAttribute("href", "/login");
  expect((await page.request.get("/register")).status()).toBe(404);
  const favicon = await page.request.get("/icon.svg");
  expect(favicon.ok()).toBe(true);
  expect(favicon.headers()["content-type"]).toContain("image/svg+xml");
  await expect(page.getByRole("banner").getByRole("img", { name: "WorkSphere" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: testInfo.outputPath("landing-desktop.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("region", { name: /Everything connected/ }).screenshot({ path: testInfo.outputPath("landing-hero.png"), animations: "disabled" });
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();

  const orbit = page.getByRole("figure", { name: "WorkSphere Orbit" });
  await orbit.getByRole("button", { name: "Play workflow" }).click();
  await expect(orbit.getByRole("button", { name: "Pause workflow" })).toBeVisible();
  await expect(orbit.getByText("Task assigned", { exact: true })).toBeVisible();
  await orbit.getByRole("button", { name: "Pause workflow" }).click();
  await orbit.getByRole("button", { name: "Progress updated" }).focus();
  await page.keyboard.press("Enter");
  await expect(orbit.getByText("75% complete", { exact: true })).toBeVisible();

  const preview = page.getByRole("region", { name: "Inside the workspace." });
  await page.getByRole("link", { name: "Explore the workspace" }).click();
  await expect(page).toHaveURL(/#preview$/);
  await expect(preview.getByText("Draft launch checklist", { exact: true })).toBeVisible();
  await preview.getByRole("button", { name: "Milestones" }).click();
  await expect(preview.getByRole("progressbar", { name: "Project completion" })).toHaveAttribute("value", "3");
  await preview.screenshot({ path: testInfo.outputPath("interactive-preview.png"), animations: "disabled" });
  await preview.getByRole("button", { name: "Activity" }).focus();
  await page.keyboard.press("Enter");
  await expect(preview.getByText("Notification", { exact: true })).toBeVisible();
  for (const width of [1440, 1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await fitsViewport(page);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.screenshot({ path: testInfo.outputPath("landing-mobile.png"), fullPage: true, animations: "disabled" });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await expect(navigation).toBeHidden();
  await menu.focus();
  await page.keyboard.press("Enter");
  const product = navigation.getByRole("link", { name: "Product" });
  await product.focus();
  await expect.poll(() => product.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await expect(navigation).toBeHidden();
  await menu.click();
  await navigation.getByRole("link", { name: "How it works" }).click();
  await expect(page).toHaveURL(/#how-it-works$/);
  await expect(navigation).toBeHidden();
  expect([...requests]).toEqual([new URL(page.url()).origin]);
});

test("reduced motion keeps the static Orbit and manual controls usable", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const orbit = page.getByRole("figure", { name: "WorkSphere Orbit" });
  await expect(orbit.getByRole("button", { name: "Play workflow" })).toBeHidden();
  await expect(orbit.getByRole("button", { name: "Project created" })).toHaveAttribute("aria-pressed", "true");
  await page.locator(".orbit-window").hover();
  await expect.poll(() => page.locator(".orbit-scene").evaluate(element => getComputedStyle(element).transform)).toBe("none");
  await orbit.getByRole("button", { name: "Task completed" }).click();
  await expect(orbit.getByText("Done", { exact: true })).toBeVisible();
});

test("public sign-in reaches the branded protected workspace", async ({ page }, testInfo) => {
  const password = process.env.E2E_PASSWORD;
  if (!password) throw new Error("An isolated browser fixture is required.");
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }).first().click();
  const email = page.getByRole("textbox", { name: "Email", exact: true });
  await expect(email).toBeVisible();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await fitsViewport(page);
    if (width === 390) {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: testInfo.outputPath("sign-in-mobile.png"), fullPage: true });
    }
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: testInfo.outputPath("sign-in.png"), fullPage: true });
  await email.fill("cobalt-owner@example.test");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome to Fixture cobalt" })).toBeVisible();
  await expect(page.getByRole("link", { name: "WorkSphere", exact: true })).toHaveAttribute("href", "/api/workspace");
  await page.screenshot({ path: testInfo.outputPath("workspace-shell.png"), fullPage: true });
});
