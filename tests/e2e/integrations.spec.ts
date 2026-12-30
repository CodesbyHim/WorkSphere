import { test, expect } from "./test-fixtures.js";
import type { Page } from "@playwright/test";

const origin = "http://127.0.0.1:3400";
const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
let org = id(1);
const project = id(61), task = id(81);
const taskPath = `/api/workspace/organizations/${org}/projects/${project}/tasks/${task}`;
const apiTask = `/api/v1/organizations/${org}/projects/${project}/tasks/${task}`;
async function login(page: Page, email = "cobalt-owner@example.test") {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/api\/workspace/);
}
async function inviteSettings(page: Page, email: string) {
  await page.goto(`/api/workspace/organizations/${org}`);
  await page.getByRole("link", { name: "Invitations" }).click();
  await page.getByLabel("Recipient email").fill(email);
  await page.getByRole("combobox", { name: "Role" }).selectOption("member");
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByText(new RegExp(email))).toBeVisible();
}
async function createInvitationWorkspace(page: Page, name: string) {
  const csrf = (await page.context().cookies()).find(cookie => cookie.name === "ws_csrf")?.value;
  expect(csrf).toBeTruthy();
  const response = await page.request.post("/api/v1/organizations", {
    data: { name }, headers: { Origin: origin, "X-CSRF-Token": csrf! },
  });
  expect(response.status()).toBe(201);
  org = (await response.json() as { organization: { id: string } }).organization.id;
}
async function messageFor(email: string) {
  const api = process.env.E2E_MAILPIT_HTTP_URL!;
  for (let n=0;n<40;n++) {
    const messages = await (await fetch(`${api}/api/v1/messages`)).json() as { messages: Array<{ ID: string; To: Array<{ Address: string }> }> };
    const found = messages.messages.find(message => message.To.some(to => to.Address.toLowerCase() === email.toLowerCase()));
    if (found) return await (await fetch(`${api}/api/v1/message/${found.ID}`)).json() as { Text: string; HTML: string };
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Mailpit did not receive invitation to ${email}`);
}
function linkFrom(message: { Text: string; HTML: string }) {
  const content = `${message.Text}\n${message.HTML}`;
  const match = content.match(/https?:\/\/127\.0\.0\.1:3400\/invitations\/accept(?:#[A-Za-z0-9_-]+)?/);
  if (!match) throw new Error("Mailpit invitation link missing");
  return match[0];
}
test("owner sends real Mailpit invitations and new and existing recipients onboard", async ({ page, browser }) => {
  await login(page);
  await createInvitationWorkspace(page, `Mailpit onboarding ${Date.now()}`);
  const fresh = `browser-${Date.now()}@example.test`;
  await inviteSettings(page, fresh);
  await expect(page.getByText(/Email queued|Accepted by provider|Delivered/)).toBeVisible({ timeout: 15_000 });
  const firstMessage = await messageFor(fresh);
  const firstLink = linkFrom(firstMessage);
  await page.reload();
  await expect(page.getByRole("row", { name: new RegExp(`${fresh}.*Accepted by provider|${fresh}.*Delivered`) })).toBeVisible();
  const recipient = await browser.newPage();
  await recipient.goto(firstLink);
  await recipient.getByRole("button", { name: "Set up a new account" }).click();
  await recipient.getByLabel("Display name").fill("Browser Recipient");
  await recipient.getByLabel("Password", { exact: true }).fill("New-Secure-Password-123!");
  await recipient.getByLabel(/Confirm password/i).fill("New-Secure-Password-123!");
  await recipient.getByRole("button", { name: "Set up account" }).click();
  await expect(recipient.getByText(/Your account is ready/)).toBeVisible();
  await recipient.getByRole("link", { name: "Go to sign in" }).click();
  await recipient.getByLabel("Email", { exact: true }).fill(fresh);
  await recipient.getByLabel("Password", { exact: true }).fill("New-Secure-Password-123!");
  await recipient.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(recipient).toHaveURL(/\/api\/workspace/);

  const existing = "shared@example.test";
  await inviteSettings(page, existing);
  const existingLink = linkFrom(await messageFor(existing));
  const existingPage = await browser.newPage();
  await existingPage.goto(existingLink);
  await existingPage.getByLabel("Email", { exact: true }).fill(existing);
  await existingPage.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await existingPage.getByRole("button", { name: "Sign in", exact: true }).click();
  await existingPage.getByRole("button", { name: "Accept invitation" }).click();
  await expect(existingPage).toHaveURL(new RegExp(`/organizations/${org}`));
  await existingPage.close(); await recipient.close();
});

test("revoked invitations reject and task attachments stream through authorized browser proxy", async ({ page, browser }, testInfo) => {
  await login(page);
  await createInvitationWorkspace(page, `Revoked onboarding ${Date.now()}`);
  const email = `revoked-${Date.now()}@example.test`;
  await inviteSettings(page, email);
  const inviteLink = linkFrom(await messageFor(email));
  await page.reload();
  await expect(page.getByRole("row", { name: new RegExp(email) })).toBeVisible();
  const row = page.getByRole("row", { name: new RegExp(email) });
  const shortValues = row.locator('[data-column="Role"] .capitalize, time, button');
  expect(await shortValues.count()).toBe(4);
  expect(await shortValues.evaluateAll(nodes => nodes.every(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set(Array.from(range.getClientRects()).filter(rect => rect.width).map(rect => Math.round(rect.top))).size === 1;
  }))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("invitations-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("row", { name: new RegExp(email) }).screenshot({ path: testInfo.outputPath("invitation-mobile.png") });
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: new RegExp(`Revoke invitation for ${email}`) }).click();
  const recipient = await browser.newPage(); await recipient.goto(inviteLink);
  await recipient.getByRole("button", { name: "Set up a new account" }).click();
  await recipient.getByLabel("Display name").fill("Revoked Recipient");
  await recipient.getByLabel("Password", { exact: true }).fill("New-Secure-Password-123!");
  await recipient.getByLabel(/Confirm password/i).fill("New-Secure-Password-123!");
  await recipient.getByRole("button", { name: "Set up account" }).click();
  await expect(recipient.getByRole("alert")).toBeVisible(); await recipient.close();

  await page.goto(taskPath);
  const input = page.getByLabel("Choose a file");
  await input.setInputFiles({ name: "browser-check.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
  await expect(page.getByText("browser-check.csv", { exact: true })).toBeVisible();
  const attachments = page.getByRole("region", { name: "Attachments" });
  await attachments.screenshot({ path: testInfo.outputPath("attachments-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await attachments.screenshot({ path: testInfo.outputPath("attachments-desktop.png") });
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download browser-check.csv" }).click(); await download;
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Delete browser-check.csv" }).click();
  await expect(page.getByText("browser-check.csv")).toHaveCount(0);
  await input.setInputFiles({ name: "bad.exe", mimeType: "application/octet-stream", buffer: Buffer.from("bad") });
  await expect(page.locator("p[role=alert]")).toContainText(/file type/i);
  await input.setInputFiles({ name: "large.csv", mimeType: "text/csv", buffer: Buffer.alloc(10_485_761) });
  await expect(page.locator("p[role=alert]")).toContainText(/10 MiB/i);

  const auditor = await browser.newPage();
  await login(auditor, "auditor@example.test");
  const csrf = (await auditor.context().cookies()).find(cookie => cookie.name === "ws_csrf")?.value;
  const denied = await auditor.request.post(`/api/v1/organizations/${id(1)}/projects/${project}/tasks/${task}/attachments`, {
    data: Buffer.from("a,b\n1,2\n"), headers: { Origin: origin, "X-CSRF-Token": csrf!,
      "Content-Type": "application/octet-stream", "X-Attachment-Filename": "denied.csv", "X-Attachment-Media-Type": "text/csv" },
  });
  expect([403, 404]).toContain(denied.status());
  const crossTenant = await auditor.request.get(`/api/v1/organizations/${id(2)}/projects/${id(62)}/tasks/${id(82)}/attachments`);
  expect(crossTenant.status()).toBe(404);
  await auditor.close();
});
