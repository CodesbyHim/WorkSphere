import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "./test-fixtures.js";

test.use({ trace: "off", screenshot: "off" });

const origin = "http://127.0.0.1:3400";
const continuation = "/invitations/accept";
const workspace = "/api/workspace";
const fixturePassword = () => {
  if (!process.env.E2E_PASSWORD) throw new Error("Isolated browser fixture password required.");
  return process.env.E2E_PASSWORD;
};

async function enterCredentials(page: Page, email: string, password: string) {
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function invitationWorkspace(page: Page, name: string) {
  await page.goto("/login");
  await enterCredentials(page, "cobalt-owner@example.test", fixturePassword());
  await expect(page).toHaveURL(`${origin}${workspace}`);
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "ws_csrf")?.value;
  if (!csrf) throw new Error("Fixture owner session required.");
  const created = await page.request.post("/api/v1/organizations", {
    data: { name }, headers: { Origin: origin, "X-CSRF-Token": csrf },
  });
  expect(created.status()).toBe(201);
  const { organization } = await created.json() as { organization: { id: string } };
  const path = `${workspace}/organizations/${organization.id}`;
  await page.goto(path);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Invitations", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Organization invitations" })).toBeVisible();
  return path;
}

async function issue(page: Page, email: string, role: string) {
  await page.getByLabel("Recipient email").fill(email);
  await page.getByRole("combobox", { name: "Role" }).selectOption(role);
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByText(/You cannot retrieve it later/)).toBeVisible();
  await page.getByRole("button", { name: "Copy invitation link" }).click();
  await expect(page.getByText(/Invitation link copied/)).toBeVisible();
  const url = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(url.origin).toBe(origin);
  expect(url.pathname).toBe(continuation);
  expect(url.search).toBe("");
  expect(/^#[A-Za-z0-9_-]{43}$/.test(url.hash)).toBe(true);
  return url;
}

async function openInvite(page: Page, url: URL) {
  const response = await page.goto(url.href);
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(response?.headers()["cache-control"]).toContain("no-store");
  await expect(page).toHaveURL(`${origin}${continuation}`);
}

async function storageContains(page: Page, values: string[]) {
  return page.evaluate(secrets => {
    const contents = JSON.stringify([localStorage, sessionStorage]);
    return secrets.some(secret => contents.includes(secret));
  }, values);
}

test("owners copy and revoke manual links and an existing recipient can join a workspace", async ({ page, context, browser }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const org = await invitationWorkspace(page, "Invitation browser workspace");
  const email = "shared@example.test";
  const url = await issue(page, email, "auditor");
  expect(await storageContains(page, [url.hash.slice(1)])).toBe(false);
  const recipientContext = await browser.newContext();
  try {
    const recipient = await recipientContext.newPage();
    await openInvite(recipient, url);
    await enterCredentials(recipient, email, fixturePassword());
    await expect(recipient.getByText(email, { exact: true })).toBeVisible();
    const accepted = recipient.waitForResponse(response => response.url().endsWith("/organizations/invitations/accept") &&
      response.request().method() === "POST");
    await recipient.getByRole("button", { name: "Accept invitation" }).click();
    const response = await accepted;
    expect(response.ok()).toBe(true);
    expect(response.request().url().includes(url.hash.slice(1))).toBe(false);
    expect(response.request().postDataJSON()?.token === url.hash.slice(1)).toBe(true);
    await expect(recipient).toHaveURL(`${origin}${org}`);
    await expect(recipient.getByLabel("Current organization").locator("option:checked")).toHaveText("Invitation browser workspace · auditor");
    const options = recipient.getByLabel("Current organization").locator("option");
    await expect(options).toContainText(["Fixture cobalt · manager", "Fixture willow · member"]);
    await expect(recipient.getByRole("link", { name: "Invitations", exact: true })).toHaveCount(0);
    expect(await storageContains(recipient, [url.hash.slice(1), fixturePassword()])).toBe(false);
  } finally { await recipientContext.close(); }

  await page.bringToFront();
  const revokeEmail = "revoked-browser-invitation@example.test";
  await issue(page, revokeEmail, "member");
  page.once("dialog", dialog => { void dialog.dismiss(); });
  const revoke = page.getByRole("button", { name: `Revoke invitation for ${revokeEmail}` });
  await revoke.click();
  await expect(revoke).toBeVisible();
  page.once("dialog", dialog => { void dialog.accept(); });
  await revoke.click();
  await expect(page.getByRole("row", { name: new RegExp(revokeEmail) })).toContainText("revoked");
});

test("an explicitly enabled test invitation sets up an account before normal sign-in", async ({ page, context, browser }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const org = await invitationWorkspace(page, "Provisioning browser workspace");
  const email = "new-browser-recipient@example.test";
  const url = await issue(page, email, "member");
  const recipientContext = await browser.newContext();
  try {
    const recipient = await recipientContext.newPage();
    await openInvite(recipient, url);
    await recipient.getByRole("button", { name: "Set up a new account" }).click();
    const password = randomUUID() + "-synthetic";
    await recipient.getByLabel("Display name").fill("Browser invite recipient");
    await recipient.getByLabel("Password", { exact: true }).fill(password);
    await recipient.getByLabel(/Confirm password/i).fill(password);
    await recipient.getByRole("button", { name: "Set up account" }).click();
    await expect(recipient.getByText(/Your account is ready/)).toBeVisible();
    expect((await recipientContext.cookies()).some(cookie => cookie.name.startsWith("ws_"))).toBe(false);
    expect(await storageContains(recipient, [password, url.hash.slice(1)])).toBe(false);
    await recipient.getByRole("link", { name: "Go to sign in" }).click();
    await expect(recipient).toHaveURL(`${origin}/login`);
    await enterCredentials(recipient, email, password);
    await expect(recipient).toHaveURL(`${origin}${workspace}`);
    await expect(recipient.getByLabel("Current organization")).toHaveValue(org.split("/").at(-1)!);
  } finally { await recipientContext.close(); }
});
