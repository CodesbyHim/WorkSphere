import { expect, test } from "./test-fixtures.js";
import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const task = `/api/workspace/organizations/${id(1)}/projects/${id(61)}/tasks/${id(81)}`;
const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
test.afterAll(async () => { await db.end(); });

async function login(page: Page, name: string) {
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
  await page.goto(task);
  await expect(page.getByRole("heading", { name: "Comments" })).toBeVisible();
}

test("task comments reconcile across writer, owner and auditor sessions", async ({ browser }, testInfo) => {
  const writerContext = await browser.newContext(), ownerContext = await browser.newContext(), auditorContext = await browser.newContext();
  try {
    const writer = await writerContext.newPage(), owner = await ownerContext.newPage(), auditor = await auditorContext.newPage();
    await login(writer, "shared"); await login(owner, "cobalt-owner"); await login(auditor, "auditor");
    await expect(auditor.getByLabel("Add a comment")).toHaveCount(0);
    await writer.getByLabel("Add a comment").fill("Browser comment one");
    await writer.getByRole("button", { name: "Post comment" }).click();
    await expect(owner.getByText("Browser comment one")).toBeVisible();
    await expect(auditor.getByText("Browser comment one")).toBeVisible();
    await writer.getByRole("region", { name: "Comments" }).screenshot({ path: testInfo.outputPath("comments-desktop.png") });
    await auditor.setViewportSize({ width: 390, height: 844 });
    await auditor.getByRole("region", { name: "Comments" }).screenshot({ path: testInfo.outputPath("comments-mobile.png") });
    await writer.getByRole("button", { name: "Edit comment" }).click();
    await writer.getByRole("dialog", { name: "Edit comment" }).getByRole("textbox").fill("Browser comment edited");
    await writer.getByRole("button", { name: "Save edit" }).click();
    await expect(owner.getByText("Browser comment edited")).toBeVisible();
    await writer.getByRole("button", { name: "Delete comment" }).click();
    await expect(owner.getByText("Comment deleted.")).toBeVisible();
    await expect(auditor.getByText("Comment deleted.")).toBeVisible();

    await writer.getByLabel("Add a comment").fill("Moderate this comment");
    await writer.getByRole("button", { name: "Post comment" }).click();
    await expect(owner.getByText("Moderate this comment")).toBeVisible();
    await owner.getByRole("button", { name: "Moderate comment" }).click();
    await owner.getByLabel("Moderation reason").fill("Synthetic policy reason");
    await owner.getByRole("button", { name: "Confirm moderation" }).click();
    await expect(owner.getByText("Comment deleted.")).toHaveCount(2);
    await expect(auditor.getByText("Comment deleted.")).toHaveCount(2);
    await writer.getByRole("button", { name: "Edit task" }).click();
    await expect(writer.getByRole("button", { name: "Save changes" })).toBeVisible();
    await writer.setViewportSize({ width: 390, height: 844 });
    expect(await writer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await writerContext.close(); await ownerContext.close(); await auditorContext.close(); }
});

test("new comment reaches only its intended inbox and remains generic after deletion", async ({ browser }) => {
  const email = `comment-recipient-${randomUUID()}@example.test`;
  const recipient = await db.query<{ user_id: string; member_id: string }>(`
    WITH new_user AS (
      INSERT INTO users (normalized_email, display_name, password_hash)
      SELECT $1, 'Comment recipient', password_hash FROM users WHERE normalized_email='assigned@example.test'
      RETURNING id
    ), new_member AS (
      INSERT INTO memberships (organization_id, user_id, role)
      SELECT $2, id, 'member' FROM new_user RETURNING id, user_id
    ), new_grant AS (
      INSERT INTO project_memberships (organization_id, project_id, member_id)
      SELECT $2, $3, id FROM new_member RETURNING member_id
    ) SELECT new_member.user_id, new_member.id AS member_id FROM new_member JOIN new_grant ON new_grant.member_id=new_member.id
  `, [email, id(1), id(61)]);
  expect(recipient.rows).toHaveLength(1);
  const ownerContext = await browser.newContext(), writerContext = await browser.newContext(), recipientContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage(), writer = await writerContext.newPage(), receiver = await recipientContext.newPage();
    let receiverStreams = 0;
    receiver.on("response", response => {
      if (response.url().endsWith(`/organizations/${id(1)}/events`) && response.status() === 200) receiverStreams++;
    });
    await login(owner, "cobalt-owner"); await login(writer, "shared");
    await login(receiver, email.replace(/@example\.test$/, ""));
    await owner.goto(`/api/workspace/organizations/${id(1)}/projects/${id(61)}/tasks/new`);
    await owner.getByRole("combobox", { name: "Assignee", exact: true }).selectOption({ label: "Comment recipient" });
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Comment notification journey");
    await owner.getByRole("button", { name: "Create task" }).click();
    await expect(owner.getByRole("heading", { name: "Comment notification journey" })).toBeVisible();
    const taskPath = new URL(owner.url()).pathname, taskId = taskPath.split("/").at(-1)!;
    await writer.goto(taskPath); await receiver.goto(taskPath);
    await expect.poll(() => receiverStreams).toBeGreaterThan(0);
    await writer.getByLabel("Add a comment").fill("Browser private comment body");
    await writer.getByRole("button", { name: "Post comment" }).click();
    await expect(owner.getByText("Browser private comment body")).toBeVisible();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM notifications n
      JOIN outbox_events e ON e.id=n.source_event_id WHERE e.comment_id IN
      (SELECT id FROM task_comments WHERE task_id=$1)`, [taskId])).rows[0].n, { timeout: 20_000 }).toBe(2);
    await expect.poll(async () => (await (await receiver.request.get(`/api/v1/organizations/${id(1)}/notifications/unread-count`)).json()).count,
      { timeout: 20_000 }).toBe(1);
    await expect(receiver.getByRole("button", { name: /Notifications \(1 unread\)/ })).toBeVisible({ timeout: 20_000 });
    await receiver.getByRole("button", { name: /Notifications/ }).click();
    const inbox = receiver.getByRole("dialog", { name: "Notifications" });
    const link = inbox.getByRole("link", { name: "New comment added to a task" });
    await expect(link).toHaveCount(1);
    await expect(inbox.getByText("Browser private comment body")).toHaveCount(0);
    const href = await link.getAttribute("href");
    expect(href).not.toBeNull();
    expect(new URL(href ?? "", owner.url()).pathname).toBe(taskPath);
    const rows = await db.query(`SELECT n.recipient_id, e.payload FROM notifications n
      JOIN outbox_events e ON e.id=n.source_event_id
      WHERE e.comment_id IN (SELECT id FROM task_comments WHERE task_id=$1)`, [taskId]);
    expect(rows.rows.map(row => row.recipient_id).sort()).toEqual([id(21), recipient.rows[0].member_id].sort());
    expect(JSON.stringify(rows.rows)).not.toContain("Browser private comment body");
    await writer.getByRole("button", { name: "Edit comment" }).click();
    await writer.getByRole("dialog", { name: "Edit comment" }).getByRole("textbox").fill("Edited body");
    await writer.getByRole("button", { name: "Save edit" }).click();
    await writer.getByRole("button", { name: "Delete comment" }).click();
    await expect(writer.getByText("Comment deleted.")).toBeVisible();
    await expect(link).toHaveCount(1);
    await link.click();
    await expect(receiver.getByRole("heading", { name: "Comment notification journey" })).toBeVisible();
    await receiver.getByRole("button", { name: /Notifications/ }).click();
    await receiver.getByRole("dialog", { name: "Notifications" }).getByRole("button", { name: "Mark read" }).click();
    await expect(receiver.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await receiver.getByRole("dialog", { name: "Notifications" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(receiver.getByRole("dialog", { name: "Notifications" }).getByText("No notifications.")).toBeVisible();
  } finally { await ownerContext.close(); await writerContext.close(); await recipientContext.close(); }
});
