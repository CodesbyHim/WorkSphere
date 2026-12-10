import { test, expect } from "./test-fixtures.js";
import { Pool } from "pg";
import { createReminderScheduler } from "../../services/api/src/reminders/scheduler.js";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const project = `/api/workspace/organizations/${id(1)}/projects/${id(61)}`;
const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
test.afterAll(async () => { await db.end(); });

test("a real scheduled reminder reaches the open browser inbox once", async ({ browser }) => {
  const ownerContext = await browser.newContext(), recipientContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage(), recipient = await recipientContext.newPage();
    for (const [page, email] of [[owner, "cobalt-owner@example.test"], [recipient, "reminder@example.test"]] as const) {
      await page.goto("/login");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/api\/workspace/);
    }
    await expect(recipient.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await recipient.getByRole("button", { name: "Notifications", exact: true }).click();
    const inbox = recipient.getByRole("region", { name: "Notification inbox" });
    await expect(inbox.getByText("No notifications.")).toBeVisible();
    await owner.goto(`${project}/tasks/new`);
    await owner.getByRole("combobox", { name: "Assignee", exact: true }).selectOption({ label: "Reminder recipient" });
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Scheduled reminder journey");
    const created = owner.waitForResponse(response => response.url().includes("/tasks") && response.request().method() === "POST");
    await owner.getByRole("button", { name: "Create task" }).click();
    expect((await created).status()).toBe(201);
    await expect(owner.getByRole("heading", { name: "Scheduled reminder journey" })).toBeVisible();
    const taskId = new URL(owner.url()).pathname.split("/").at(-1)!;
    const now = new Date();
    const scheduled = new Date(now);
    scheduled.setUTCHours(9, 0, 0, 0);
    if (scheduled > now) scheduled.setUTCDate(scheduled.getUTCDate() - 1);
    const dueOn = scheduled.toISOString().slice(0, 10);
    await db.query("UPDATE tasks SET due_on=$1::date WHERE id=$2 AND organization_id=$3", [dueOn, taskId, id(1)]);
    const before = await db.query<{ version: number; activities: string }>(`
      SELECT task.version, (SELECT count(*)::text FROM activity WHERE task_id=task.id) activities
      FROM tasks task WHERE task.id=$1`, [taskId]);
    const scheduler = createReminderScheduler(db, { REMINDER_POLL_MS: 300_000, REMINDER_BATCH_SIZE: 500,
      REMINDER_ORGANIZATION_BATCH_SIZE: 50, REMINDER_CATCHUP_MS: 86_400_000 }, () => scheduled);
    expect(await scheduler.tick()).toBe(1);
    expect(await scheduler.tick()).toBe(0);
    await expect(recipient.getByRole("button", { name: "Notifications (1 unread)" })).toBeVisible({ timeout: 20_000 });
    const link = inbox.getByRole("link", { name: "Task due today" });
    await expect(link).toHaveAttribute("href", `${project}/tasks/${taskId}`);
    await expect(link).toHaveCount(1);
    const stored = await db.query<{ id: string; read_at: Date | null; dismissed_at: Date | null }>(`
      SELECT n.id,n.read_at,n.dismissed_at FROM notifications n
      JOIN outbox_events e ON e.organization_id=n.organization_id AND e.id=n.source_event_id
      JOIN reminder_occurrences occurrence ON occurrence.organization_id=e.organization_id AND occurrence.id=e.reminder_occurrence_id
      WHERE occurrence.task_id=$1`, [taskId]);
    expect(stored.rows).toHaveLength(1);
    const event = await db.query<{ state: string; targets: string }>(`
      SELECT e.state,(SELECT count(*)::text FROM notification_targets WHERE source_event_id=e.id) targets
      FROM outbox_events e JOIN reminder_occurrences occurrence ON occurrence.id=e.reminder_occurrence_id
      WHERE occurrence.task_id=$1`, [taskId]);
    expect(event.rows).toEqual([{ state: "completed", targets: "1" }]);
    const after = await db.query<{ version: number; activities: string }>(`
      SELECT task.version, (SELECT count(*)::text FROM activity WHERE task_id=task.id) activities
      FROM tasks task WHERE task.id=$1`, [taskId]);
    expect(after.rows).toEqual(before.rows);
    await inbox.getByRole("button", { name: "Mark read" }).click();
    await expect(recipient.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await link.click();
    await expect(recipient.getByRole("heading", { name: "Scheduled reminder journey" })).toBeVisible();
    await recipient.goBack();
    if (!await inbox.isVisible()) await recipient.getByRole("button", { name: "Notifications", exact: true }).click();
    await inbox.getByRole("button", { name: "Dismiss" }).click();
    await expect(inbox.getByText("No notifications.")).toBeVisible();
    const retained = await db.query<{ read_at: Date | null; dismissed_at: Date | null }>(
      "SELECT read_at,dismissed_at FROM notifications WHERE id=$1", [stored.rows[0].id]);
    expect(retained.rows[0].read_at).not.toBeNull();
    expect(retained.rows[0].dismissed_at).not.toBeNull();
    expect(await scheduler.tick()).toBe(0);
    expect((await db.query("SELECT id FROM notifications WHERE id=$1", [stored.rows[0].id])).rowCount).toBe(1);
  } finally { await ownerContext.close(); await recipientContext.close(); }
});
