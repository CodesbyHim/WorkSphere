import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("registers through Mailpit, onboards, and changes the account password", async ({ page, browser, baseURL }, testInfo) => {
  const inbox = process.env.E2E_MAILPIT_HTTP_URL;
  const password = process.env.E2E_PASSWORD;
  if (!inbox || !password) throw new Error("Disposable registration fixtures are required.");
  const email = `registration-${randomUUID()}@example.test`;

  await page.goto("/login");
  await expect(page.getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
  await page.goto("/");
  const getStarted = page.getByRole("main").getByRole("link", { name: "Get started", exact: true }).first();
  await expect(getStarted).toHaveAttribute("href", "/register");
  await getStarted.click();
  const send = page.getByRole("button", { name: "Send verification email" });
  await expect(send).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("registration.png"), fullPage: true });
  await page.getByLabel("Email").fill(email);
  const intake = page.waitForResponse(res => new URL(res.url()).pathname === "/api/v1/auth/registration/request");
  await send.click();
  expect((await intake).status()).toBe(202);
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Resend email" })).toBeDisabled();

  let messageId: string | undefined;
  await expect.poll(async () => {
    const { messages } = await (await fetch(`${inbox}/api/v1/messages`)).json() as {
      messages: Array<{ ID: string; To: Array<{ Address: string }> }>;
    };
    messageId = messages.find(item => item.To.some(to => to.Address === email))?.ID;
    return Boolean(messageId);
  }, { timeout: 25_000 }).toBe(true);
  const { Text } = await (await fetch(`${inbox}/api/v1/message/${messageId}`)).json() as { Text: string };
  const fragment = /\/register\/verify#([A-Za-z0-9_-]{43})/.exec(Text)?.[1];
  if (!fragment) throw new Error("Mailpit message had no registration proof.");
  const posts: string[] = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "POST" && path.startsWith("/api/v1/auth/registration/")) posts.push(path);
  });
  const preview = await page.request.head("/register/verify");
  expect(preview.status()).toBe(200);
  expect(preview.headers()["referrer-policy"]).toBe("no-referrer");
  try {
    await page.goto(`/register/verify#${fragment}`);
  } catch {
    throw new Error("The registration proof page could not be opened.");
  }
  const proceed = page.getByRole("button", { name: "Continue" });
  await expect(proceed).toBeVisible();
  expect(new URL(page.url()).hash === "").toBe(true);
  expect(posts).toEqual([]);
  await proceed.click();
  await page.getByLabel("Display name").fill("Registration Fixture");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  expect(posts).toEqual(["/api/v1/auth/registration/check"]);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Account created" })).toBeVisible();
  expect((await page.request.get("/api/v1/auth/me")).status()).toBe(401);

  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect.poll(async () => (await page.request.get("/api/v1/auth/me")).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Create your first organization" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("first-organization.png"), fullPage: true });
  await page.getByLabel("Organization name", { exact: true }).fill("Studio Launch");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Studio Launch" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Getting started progress" })).toHaveAttribute("value", "1");

  const otherSession = await browser.newPage({ baseURL });
  try {
    await otherSession.goto("/login");
    await otherSession.getByLabel("Email", { exact: true }).fill(email);
    await otherSession.getByLabel("Password", { exact: true }).fill(password);
    await otherSession.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(otherSession.getByRole("heading", { level: 1, name: "Studio Launch" })).toBeVisible();

    await page.goto("/api/workspace/account");
    const replacement = randomUUID();
    await page.getByLabel("Current password", { exact: true }).fill(password);
    await page.getByLabel("New password", { exact: true }).fill(replacement);
    await page.getByLabel("Confirm new password", { exact: true }).fill(replacement);
    await page.getByRole("button", { name: "Change password", exact: true }).click();
    await expect(page).toHaveURL(/\/login(?:\?|$)/);
    expect((await otherSession.request.get("/api/v1/auth/me")).status()).toBe(401);

    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Email or password is incorrect." })).toBeVisible();
    await page.getByLabel("Password", { exact: true }).fill(replacement);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Studio Launch" })).toBeVisible();
  } finally {
    await otherSession.close();
  }
});
