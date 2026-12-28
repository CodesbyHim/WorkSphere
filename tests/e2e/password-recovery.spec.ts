import { expect, test, type Page } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off", viewport: { width: 390, height: 844 } });

const email = "recovery-fixture@example.test";

async function submitLogin(page: Page, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const response = page.waitForResponse(res => new URL(res.url()).pathname === "/api/v1/auth/login");
  await page.getByRole("button", { name: "Sign in" }).click();
  return (await response).status();
}

test("resets a verified account through Mailpit and revokes the old session", async ({ page, browser, baseURL }) => {
  const inbox = process.env.E2E_MAILPIT_HTTP_URL;
  const oldPassword = process.env.E2E_PASSWORD, newPassword = process.env.E2E_NEW_PASSWORD;
  if (!inbox || !oldPassword || !newPassword) throw new Error("Disposable password recovery fixtures are required.");

  expect(await submitLogin(page, oldPassword)).toBe(200);
  await expect.poll(async () => (await page.request.get("/api/v1/auth/me")).status()).toBe(200);
  const recovery = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const reset = await recovery.newPage();
    await reset.goto("/login");
    await reset.getByRole("link", { name: "Forgot password?" }).click();
    await expect(reset).toHaveURL("/forgot-password");
    const send = reset.getByRole("button", { name: "Send reset email" });
    await expect(send).toBeEnabled();
    await reset.getByLabel("Email").fill(email);
    await send.click();
    await expect(reset.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await expect(reset.getByRole("status")).toContainText("If this address can be used for password recovery");
    await expect(reset.getByRole("button", { name: "Resend email" })).toBeDisabled();

    let messageId: string | undefined;
    await expect.poll(async () => {
      const { messages } = await (await fetch(`${inbox}/api/v1/messages`)).json() as {
        messages: Array<{ ID: string; To: Array<{ Address: string }> }>;
      };
      messageId = messages.find(message => message.To.some(to => to.Address === email))?.ID;
      return Boolean(messageId);
    }, { timeout: 25_000 }).toBe(true);
    const { Text } = await (await fetch(`${inbox}/api/v1/message/${messageId}`)).json() as { Text: string };
    const fragment = /\/reset-password#([A-Za-z0-9_-]{43})/.exec(Text)?.[1];
    if (!fragment) throw new Error("Mailpit did not receive a reset proof.");
    const posts: string[] = [];
    reset.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "POST" && path.startsWith("/api/v1/auth/password-reset/")) posts.push(path);
    });
    const preview = await reset.request.head("/reset-password");
    expect(preview.status()).toBe(200);
    expect(preview.headers()["referrer-policy"]).toBe("no-referrer");
    try { await reset.goto(`/reset-password#${fragment}`); }
    catch { throw new Error("Could not open the reset link."); }
    const proceed = reset.getByRole("button", { name: "Continue" });
    await expect(proceed).toBeVisible();
    expect(new URL(reset.url()).hash === "").toBe(true);
    expect(posts).toEqual([]);
    await proceed.click();
    await reset.getByLabel("New password", { exact: true }).fill(newPassword);
    await reset.getByLabel("Confirm password").fill(newPassword);
    expect(posts).toEqual(["/api/v1/auth/password-reset/check"]);
    await reset.getByRole("button", { name: "Reset password" }).click();
    await expect(reset.getByRole("heading", { name: "Password updated" })).toBeVisible();
    expect((await reset.request.get("/api/v1/auth/me")).status()).toBe(401);
    expect((await page.request.get("/api/v1/auth/me")).status()).toBe(401);
    await reset.getByRole("link", { name: "Sign in" }).click();
    expect(await submitLogin(reset, oldPassword)).toBe(401);
    expect(await submitLogin(reset, newPassword)).toBe(200);
    await expect.poll(async () => (await reset.request.get("/api/v1/auth/me")).status()).toBe(200);
  } finally {
    await recovery.close();
  }
});
