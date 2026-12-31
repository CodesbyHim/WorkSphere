import { test, expect } from "./test-fixtures.js";
import { Pool } from "pg";
import { Queue } from "bullmq";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const project = `/api/workspace/organizations/${id(1)}/projects/${id(61)}`;
const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
test.afterAll(async () => { await db.end(); });

test("project rule produces one live inbox notification that can be read and dismissed", async ({ browser }, testInfo) => {
  const ownerContext = await browser.newContext();
  const recipientContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage();
    const recipient = await recipientContext.newPage();
    for (const [page, email] of [[owner, "cobalt-owner@example.test"], [recipient, "assigned@example.test"]] as const) {
      await page.goto("/login");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/api\/workspace/);
    }
    await owner.goto(`${project}/tasks/new`);
    await owner.getByRole("combobox", { name: "Assignee", exact: true }).selectOption({ label: "Assigned member" });
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Notification journey task");
    await expect(owner.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Notification journey task");
    const creation = owner.waitForResponse(response => response.url().includes("/tasks") && response.request().method() === "POST");
    await owner.getByRole("button", { name: "Create task" }).click();
    expect((await creation).status()).toBe(201);
    await expect(owner.getByRole("heading", { name: "Notification journey task" })).toBeVisible();
    const task = new URL(owner.url()).pathname;
    const taskId = task.split("/").at(-1)!;
    await owner.goto(project);
    await expect(owner.getByRole("heading", { name: "Workflow rules" })).toBeVisible();
    await owner.getByRole("button", { name: "Create rule" }).click();
    await expect(owner.getByText("To do → In progress")).toBeVisible();
    await owner.goto(task);
    await owner.getByRole("button", { name: "Edit task" }).click();
    await owner.getByRole("combobox", { name: "Status", exact: true }).selectOption("IN_PROGRESS");
    await owner.getByRole("button", { name: "Save changes" }).click();
    await expect(owner.getByText("Task saved.")).toBeVisible();
    await expect(recipient.getByRole("button", { name: "Notifications (1 unread)" })).toBeVisible({ timeout: 20_000 });
    await recipient.getByRole("button", { name: "Notifications (1 unread)" }).click();
    const inbox = recipient.getByRole("dialog", { name: "Notifications" });
    await expect(inbox.getByRole("link", { name: "Task status changed" })).toHaveCount(1);
    await recipient.screenshot({ path: testInfo.outputPath("inbox-desktop.png") });
    await recipient.setViewportSize({ width: 320, height: 740 });
    const bounds = await inbox.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(740);
    await recipient.screenshot({ path: testInfo.outputPath("inbox-320.png") });
    await inbox.getByRole("button", { name: "Mark read" }).click();
    await expect(recipient.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await inbox.getByRole("button", { name: "Dismiss" }).click();
    await expect(inbox.getByText("No notifications.")).toBeVisible();
    const rows = await db.query<{ id: string; source_event_id: string; recipient_id: string; read_at: Date; dismissed_at: Date }>(
      `SELECT n.id,n.source_event_id,n.recipient_id,n.read_at,n.dismissed_at FROM notifications n
       JOIN outbox_events e ON e.organization_id=n.organization_id AND e.id=n.source_event_id
       JOIN activity a ON a.organization_id=e.organization_id AND a.id=e.activity_id
       WHERE a.task_id=$1 AND a.kind='task.updated'`, [taskId]);
    expect(rows.rows).toHaveLength(1);
    const stored = rows.rows[0];
    expect(stored.read_at).not.toBeNull(); expect(stored.dismissed_at).not.toBeNull();
    const queue = new Queue("worksphere-outbox", { connection: { host: "127.0.0.1", port: Number(process.env.TEST_REDIS_PORT), password: process.env.TEST_REDIS_PASSWORD } });
    try {
      const jobId = `outbox-${id(1)}-${stored.source_event_id}`;
      const job = await queue.getJob(jobId);
      expect(job).not.toBeNull();
      expect(job!.data).toEqual({ organizationId: id(1), eventId: stored.source_event_id, version: 1 });
      expect(await job!.getState()).toBe("completed");
      const previousFinish = job!.finishedOn;
      await job!.retry("completed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      await expect.poll(async () => {
        const delivered = await queue.getJob(jobId);
        return delivered && await delivered.getState() === "completed" && delivered.finishedOn !== undefined && delivered.finishedOn !== previousFinish;
      }).toBe(true);
    } finally { await queue.close(); }
    const after = await db.query(`SELECT id,source_event_id,recipient_id,read_at,dismissed_at FROM notifications WHERE source_event_id=$1 AND recipient_id=$2`, [stored.source_event_id, stored.recipient_id]);
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toEqual(stored);
    await expect(inbox.getByText("No notifications.")).toBeVisible();
    await expect(recipient.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  } finally { await ownerContext.close(); await recipientContext.close(); }
});

test("revoking a project grant clears an open task and inbox without deleting history", async ({ browser }) => {
  const ownerContext = await browser.newContext(), recipientContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage(), recipient = await recipientContext.newPage();
    for (const [page, email] of [[owner, "cobalt-owner@example.test"], [recipient, "revoked@example.test"]] as const) {
      await page.goto("/login");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/api\/workspace/);
    }
    const member = await db.query<{ id: string }>(`SELECT m.id FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.normalized_email='revoked@example.test' AND m.organization_id=$1`, [id(1)]);
    expect(member.rows).toHaveLength(1);
    await owner.goto(`${project}/tasks/new`);
    await owner.getByRole("combobox", { name: "Assignee", exact: true }).selectOption({ label: "Revocation recipient" });
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Revocation journey task");
    await expect(owner.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Revocation journey task");
    const creation = owner.waitForResponse(response => response.url().includes("/tasks") && response.request().method() === "POST");
    await owner.getByRole("button", { name: "Create task" }).click();
    expect((await creation).status()).toBe(201);
    await expect(owner.getByRole("heading", { name: "Revocation journey task" })).toBeVisible();
    const task = new URL(owner.url()).pathname, taskId = task.split("/").at(-1)!;
    await owner.goto(project);
    await owner.getByLabel("New to status").selectOption("BLOCKED");
    await owner.getByRole("button", { name: "Create rule" }).click();
    await expect(owner.getByText("To do → Blocked")).toBeVisible();
    await recipient.goto(task);
    await expect(recipient.getByRole("heading", { name: "Revocation journey task" })).toBeVisible();
    await owner.goto(task);
    await owner.getByRole("button", { name: "Edit task" }).click();
    await owner.getByRole("combobox", { name: "Status", exact: true }).selectOption("BLOCKED");
    await owner.getByRole("button", { name: "Save changes" }).click();
    await expect(recipient.getByRole("button", { name: "Notifications (1 unread)" })).toBeVisible({ timeout: 20_000 });
    await recipient.getByRole("button", { name: "Notifications (1 unread)" }).click();
    const inbox = recipient.getByRole("dialog", { name: "Notifications" });
    await expect(inbox.getByRole("link", { name: "Task status changed" })).toHaveCount(1);
    const dashboard = await recipientContext.newPage();
    await dashboard.goto("/api/workspace");
    const assignments = dashboard.getByRole("region", { name: "Assigned tasks" });
    const directory = dashboard.getByRole("region", { name: "Your projects" });
    const search = directory.getByRole("searchbox");
    const projectLink = directory.getByRole("link", { name: /Fixture cobalt project/ });
    await expect(assignments.getByRole("link", { name: "Revocation journey task" })).toBeVisible();
    const searched = dashboard.waitForResponse(response =>
      new URL(response.url()).searchParams.get("search") === "FIXTURE-1");
    await search.fill("FIXTURE-1");
    expect((await searched).status()).toBe(200);
    await expect(projectLink).toBeVisible();
    const secondSearch = dashboard.waitForResponse(response =>
      new URL(response.url()).searchParams.get("search") === "Fixture cobalt");
    await search.fill("Fixture cobalt");
    expect((await secondSearch).status()).toBe(200);
    await expect(projectLink).toBeVisible();
    const revokePath = `/api/v1/organizations/${id(1)}/projects/${id(61)}/grants/${member.rows[0].id}`;
    const revoked = await owner.evaluate(async path => {
      const csrf = document.cookie.split("; ").find(value => value.startsWith("ws_csrf="))?.slice(8) ?? "";
      return (await fetch(path, { method: "DELETE", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify({ expectedGrantedAt: (await (await fetch(path.slice(0, path.lastIndexOf("/")))).json())
          .data.find((row: { memberId: string }) => path.endsWith("/" + row.memberId)).grantedAt }) })).status;
    }, revokePath);
    expect(revoked).toBe(204);
    await expect(assignments.getByText("You have no assigned tasks.")).toBeVisible();
    await expect(directory.getByText("No listed projects match your search.")).toBeVisible();
    await expect(dashboard.getByRole("region", { name: "Assigned work" }).locator("dd").first()).toHaveText("0");
    // Inspect the old search while its replacement is held at the network boundary.
    const cachedPath = "**/projects?limit=20&search=FIXTURE-1";
    let release!: () => void;
    const hold = new Promise<void>(done => { release = done; });
    await dashboard.route(cachedPath, async route => { await hold; await route.continue(); });
    const replacement = dashboard.waitForRequest(cachedPath);
    try {
      await search.fill("FIXTURE-1");
      await replacement;
      await expect(directory.getByText("Loading authorized projects…")).toBeVisible();
      await expect(projectLink).toHaveCount(0);
    } finally { release(); }
    await expect(directory.getByText("No listed projects match your search.")).toBeVisible();
    await expect(recipient.getByText("This task is no longer available to you.")).toBeVisible();
    await expect(recipient.getByRole("button", { name: "Edit task" })).toHaveCount(0);
    await expect(recipient.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await expect(inbox.getByText("No notifications.")).toBeVisible();
    expect((await recipient.request.get(`/api/v1/organizations/${id(1)}/projects/${id(61)}/tasks/${taskId}`)).status()).toBe(404);
    expect((await recipient.request.get(`/api/v1/organizations/${id(1)}/notifications/unread-count`)).status()).toBe(200);
    const remaining = await db.query(`SELECT n.id FROM notifications n JOIN outbox_events e ON e.id=n.source_event_id JOIN activity a ON a.id=e.activity_id WHERE a.task_id=$1`, [taskId]);
    expect(remaining.rows).toHaveLength(1);
  } finally { await ownerContext.close(); await recipientContext.close(); }
});

test("organization membership revocation clears an open browser session", async ({ browser }) => {
  const ownerContext = await browser.newContext(), memberContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage(), member = await memberContext.newPage();
    await owner.goto("/login");
    await owner.getByLabel("Email", { exact: true }).fill("cobalt-owner@example.test");
    await owner.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
    await owner.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(owner).toHaveURL(/\/api\/workspace/);
    await member.goto("/login");
    await member.getByLabel("Email", { exact: true }).fill("membership-revoked@example.test");
    await member.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
    await member.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(member).toHaveURL(/\/api\/workspace/);

    const taskPath = `${project}/tasks/${id(84)}`;
    await member.goto(taskPath);
    await expect(member.getByRole("heading", { name: "Assigned task", exact: true })).toBeVisible();

    const membership = await db.query<{ id: string; role: string; joined_at: Date }>(
      `SELECT m.id, m.role, m.joined_at FROM memberships m JOIN users u ON u.id=m.user_id
       WHERE u.normalized_email='membership-revoked@example.test' AND m.organization_id=$1`,
      [id(1)],
    );
    expect(membership.rows).toHaveLength(1);
    const revokeStatus = await owner.evaluate(async ({ organizationId, membershipId, expected }) => {
      const csrf = document.cookie.split("; ").find(value => value.startsWith("ws_csrf="))?.slice(8) ?? "";
      const response = await fetch(`/api/v1/organizations/${organizationId}/memberships/${membershipId}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(csrf) },
        body: JSON.stringify({ expected }),
      });
      return response.status;
    }, { organizationId: id(1), membershipId: membership.rows[0].id,
      expected: { role: membership.rows[0].role, joinedAt: membership.rows[0].joined_at.toISOString(), enabled: true } });
    expect(revokeStatus).toBe(204);

    await expect(member.getByText(/not available|not have access|no longer available/i)).toBeVisible({ timeout: 20_000 });
    await expect(member.getByRole("button", { name: "Edit task" })).toHaveCount(0);
    expect((await member.request.get(`/api/v1/organizations/${id(1)}/projects/${id(61)}/tasks/${id(84)}`)).status()).toBe(404);
    expect((await member.request.get("/api/v1/organizations")).status()).toBe(200);
    const remaining = await db.query(
      "SELECT removed_at FROM memberships WHERE id=$1",
      [membership.rows[0].id],
    );
    expect(remaining.rows[0].removed_at).not.toBeNull();
  } finally { await ownerContext.close(); await memberContext.close(); }
});

test("missed stream hints recover on reconnect and independently on the periodic read", async ({ browser }) => {
  const ownerContext = await browser.newContext(), viewerContext = await browser.newContext();
  try {
    const owner = await ownerContext.newPage(), viewer = await viewerContext.newPage();
    await viewer.clock.install();
    let streams = 0;
    viewer.on("response", response => { if (response.url().endsWith(`/organizations/${id(1)}/events`) && response.status() === 200) streams++; });
    for (const [page, email] of [[owner, "cobalt-owner@example.test"], [viewer, "shared@example.test"]] as const) {
      await page.goto("/login");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/api\/workspace/);
    }
    await expect.poll(() => streams).toBeGreaterThan(0);
    await owner.goto(`${project}/tasks/new`);
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Missed stream original");
    const creation = owner.waitForResponse(response => response.url().includes("/tasks") && response.request().method() === "POST");
    await owner.getByRole("button", { name: "Create task" }).click();
    expect((await creation).status()).toBe(201);
    await expect(owner.getByRole("heading", { name: "Missed stream original" })).toBeVisible();
    const task = new URL(owner.url()).pathname;
    await viewer.goto(task);
    await expect(viewer.getByRole("heading", { name: "Missed stream original" })).toBeVisible();
    await viewerContext.setOffline(true);
    await owner.getByRole("button", { name: "Edit task" }).click();
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Recovered after reconnect");
    await owner.getByRole("button", { name: "Save changes" }).click();
    await expect(owner.getByText("Task saved.")).toBeVisible();
    await expect(viewer.getByRole("heading", { name: "Missed stream original" })).toBeVisible();
    await viewerContext.setOffline(false);
    await expect(viewer.getByRole("heading", { name: "Recovered after reconnect" })).toBeVisible();
    await viewer.route(`**/api/v1/organizations/${id(1)}/events`, route => route.abort());
    await viewer.evaluate(() => window.dispatchEvent(new Event("offline")));
    await owner.getByRole("button", { name: "Edit task" }).click();
    await owner.getByRole("textbox", { name: "Title", exact: true }).fill("Recovered by periodic read");
    await owner.getByRole("button", { name: "Save changes" }).click();
    await expect(owner.getByText("Task saved.")).toBeVisible();
    await expect(viewer.getByRole("heading", { name: "Recovered after reconnect" })).toBeVisible();
    await viewer.clock.fastForward(60_000);
    await expect(viewer.getByRole("heading", { name: "Recovered by periodic read" })).toBeVisible();
  } finally { await ownerContext.close(); await viewerContext.close(); }
});
