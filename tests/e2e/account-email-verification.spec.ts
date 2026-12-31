import { expect, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("an existing account verifies its email through Mailpit and explicit confirmation", async ({ browser, page, baseURL }) => {
  const inbox = process.env.E2E_MAILPIT_HTTP_URL;
  const password = process.env.E2E_PASSWORD;
  if (!inbox || !password) throw new Error("Disposable account verification fixtures are required.");
  const email = "workflow-owner@example.test";

  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("/api/workspace");
  await page.goto("/api/workspace/account");
  const settings = page.getByRole("region", { name: "Email verification" });
  await expect(settings.getByText("Unverified", { exact: true })).toBeVisible();
  await settings.getByLabel("Current password for verification").fill(password);
  await settings.getByRole("button", { name: "Send verification email" }).click();
  await expect(settings.getByRole("button", { name: "Resend verification email" })).toBeDisabled();

  let messageId: string | undefined;
  await expect.poll(async () => {
    const { messages } = await (await fetch(`${inbox}/api/v1/messages`)).json() as {
      messages: Array<{ ID: string; To: Array<{ Address: string }> }>;
    };
    messageId = messages.find(message => message.To.some(to => to.Address === email))?.ID;
    return Boolean(messageId);
  }, { timeout: 25_000 }).toBe(true);
  const { Text } = await (await fetch(`${inbox}/api/v1/message/${messageId}`)).json() as { Text: string };
  const fragment = /\/account\/verify-email#([A-Za-z0-9_-]{43})/.exec(Text)?.[1];
  if (!fragment) throw new Error("Mailpit did not receive an existing-account verification proof.");

  const verification = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const proof = await verification.newPage();
    const posts: string[] = [];
    proof.on("request", request => {
      if (new URL(request.url()).pathname === "/api/v1/auth/account/email-verification/complete") posts.push(request.method());
    });
    try { await proof.goto(`/account/verify-email#${fragment}`); }
    catch { throw new Error("The account verification page could not be opened."); }
    const verify = proof.getByRole("button", { name: "Verify email" });
    await expect(verify).toBeVisible();
    expect(new URL(proof.url()).hash).toBe("");
    expect(posts).toEqual([]);
    await verify.click();
    await expect(proof.getByText("Sign in to the account that requested this link.")).toBeVisible();
    await proof.getByLabel("Email", { exact: true }).fill(email);
    await proof.getByLabel("Password", { exact: true }).fill(password);
    await proof.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(verify).toBeVisible();
    expect(posts).toEqual(["POST"]);
    await verify.click();
    await expect(proof.getByRole("status")).toContainText("Your email is verified.");
    expect(posts).toEqual(["POST", "POST"]);
    await proof.getByRole("link", { name: "Return to account settings" }).click();
    await expect(proof.getByRole("region", { name: "Email verification" }).getByText("Verified", { exact: true })).toBeVisible();
  } finally { await verification.close(); }
});
