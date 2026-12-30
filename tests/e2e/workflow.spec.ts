import { test, expect } from "./test-fixtures.js";
import type { Page, TestInfo } from "@playwright/test";
import { Pool } from "pg";
import { Queue } from "bullmq";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const project = `/api/workspace/organizations/${id(1)}/projects/${id(61)}`;
const task = `${project}/tasks/${id(81)}`;
const taskApi = `/api/v1/organizations/${id(1)}/projects/${id(61)}/tasks/${id(81)}`;
const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
test.afterAll(async () => { await db.end(); });

function addWorkflowDiagnostics(page: Page) {
  const events: { type: string; detail: string }[] = [];
  page.on("console", message => {
    if (message.type() === "error") events.push({ type: "console", detail: "Browser console error" });
  });
  page.on("pageerror", () => {
    events.push({ type: "pageerror", detail: "Unhandled browser exception" });
  });
  page.on("requestfailed", () => {
    events.push({ type: "requestfailed", detail: "Browser request failed" });
  });
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400) {
      const endpoint = /^\/api\/v1\/organizations\/[^/]+\/events$/.test(path) ? "organization events" : "other endpoint";
      const retryAfter = response.headers()["retry-after"];
      const retry = retryAfter === "30" || retryAfter === "60" ? ` (Retry-After ${retryAfter}s)` : "";
      events.push({ type: "http-response", detail: `${response.request().method()} ${response.status()} ${endpoint}${retry}` });
    }
    if (response.request().method() === "POST") {
      const operation = path.endsWith("/projects") ? "project" : path.endsWith("/milestones") ? "milestone" : path.endsWith("/tasks") ? "task" : undefined;
      if (operation) events.push({ type: "creation-response", detail: `${operation}: ${response.status()}` });
    }
  });
  return events;
}

async function attachWorkflowDiagnostics(page: Page, testInfo: TestInfo, events: { type: string; detail: string }[]) {
  const state = await page.evaluate(() => ({
    path: location.pathname,
    messages: Array.from(document.querySelectorAll("h1,[role=alert],[role=status]"))
      .map(element => element.textContent?.trim() ?? "").filter(Boolean),
    forms: Array.from(document.forms).map(form => Array.from(form.querySelectorAll("input,textarea,select")).map(control => {
      const field = control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      return {
        label: field.labels?.[0]?.textContent?.trim() ?? field.id ?? field.name,
        valid: field.validity.valid,
        validationMessage: field.validationMessage,
      };
    })),
  })).catch(() => ({ path: "[unavailable]", messages: [], forms: [] }));
  await testInfo.attach("workflow-diagnostics.json", {
    body: JSON.stringify({ events, state }),
    contentType: "application/json",
  });
}

async function submitLogin(page: Page, name: string) {
  await page.getByLabel("Email", { exact: true }).fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/api\/workspace/);
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
}

async function login(page: Page, name: string) {
  page.setDefaultTimeout(10_000);
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await submitLogin(page, name);
}
async function openEditor(page: Page, path = task) {
  await page.goto(path);
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save changes", exact: true })).toBeVisible();
}
async function save(page: Page, status: number, expectedVersion: number, api = taskApi) {
  const response = page.waitForResponse(r => r.url().endsWith(api) && r.request().method() === "PATCH");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  const result = await response;
  expect(result.status()).toBe(status);
  expect(result.request().postDataJSON().expectedVersion).toBe(expectedVersion);
  return result.json();
}
async function integrity(version: number, updates: number) {
  const stored = await db.query("SELECT version,title,description,priority FROM tasks WHERE id=$1", [id(81)]);
  expect(stored.rows[0].version).toBe(version);
  const activity = await db.query("SELECT id,kind,accepted_version,delta FROM activity WHERE task_id=$1 ORDER BY accepted_version", [id(81)]);
  expect(activity.rows.map(r => [r.kind, r.accepted_version])).toEqual([
    ["task.created", 1], ...Array.from({ length: updates }, (_, i) => ["task.updated", i + 2]),
  ]);
  const outbox = await db.query("SELECT o.activity_id,o.kind FROM outbox_events o JOIN activity a ON a.id=o.activity_id WHERE a.task_id=$1", [id(81)]);
  expect(outbox.rows).toHaveLength(updates + 1);
  expect(outbox.rows).toEqual(expect.arrayContaining(activity.rows.map(r => ({ activity_id: r.id, kind: r.kind }))));
  return { stored: stored.rows[0], activity: activity.rows };
}

test("combined concurrency: two editors, transactional history, durable notification and redelivery", async ({ browser }) => {
  const aContext = await browser.newContext(), bContext = await browser.newContext(), cleanContext = await browser.newContext();
  try {
    const a = await aContext.newPage(), b = await bContext.newPage(), clean = await cleanContext.newPage();
    await login(a, "shared"); await login(b, "cobalt-owner"); await login(clean, "auditor");
    // A unique transition avoids interference with the default rule used by other journeys.
    await b.goto(project);
    await b.getByLabel("New from status").selectOption("TODO");
    await b.getByLabel("New to status").selectOption("DONE");
    await b.getByRole("button", { name: "Create rule", exact: true }).click();
    await expect(b.getByText("To do \u2192 Done")).toBeVisible();
    await openEditor(a); await openEditor(b); await clean.goto(task);
    await expect(clean.getByRole("heading", { name: "Fixture cobalt task", exact: true })).toBeVisible();
    await expect(a.getByText("Based on version 1")).toBeVisible();
    await expect(b.getByText("Based on version 1")).toBeVisible();
    await a.getByRole("textbox", { name: "Title", exact: true }).fill("Accepted A title");
    await a.getByRole("combobox", { name: "Priority", exact: true }).selectOption("HIGH");
    await a.getByRole("combobox", { name: "Status", exact: true }).selectOption("DONE");
    await b.getByRole("textbox", { name: "Title", exact: true }).fill("Preserved B title");
    await b.getByRole("textbox", { name: "Description", exact: true }).fill("Combined B description");
    expect((await save(a, 200, 1)).task.version).toBe(2);
    await integrity(2, 1);
    await expect(b.getByText(/A newer task version \(2\) is available/)).toBeVisible();
    await expect(b.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Preserved B title");
    await expect(b.getByText(/Based on version 1/)).toBeVisible();
    await expect(clean.getByRole("heading", { name: "Accepted A title", exact: true })).toBeVisible();
    await expect(clean.getByText("Task updated · Version 2", { exact: true })).toBeVisible();
    expect((await save(b, 409, 1)).error.code).toBe("CONFLICT");
    await integrity(2, 1);
    // Assert delivery for this accepted event before the separate deliberate retry.
    const accepted = await db.query(`SELECT o.id,o.state,a.actor_member_id,t.assignee_id
      FROM outbox_events o JOIN activity a ON a.id=o.activity_id JOIN tasks t ON t.id=a.task_id
      WHERE a.task_id=$1 AND a.accepted_version=2`, [id(81)]);
    expect(accepted.rows).toHaveLength(1);
    const event = accepted.rows[0];
    expect(event.actor_member_id).not.toBe(event.assignee_id);
    const deliveries = () => db.query("SELECT id,recipient_id FROM notifications WHERE source_event_id=$1", [event.id]);
    await expect.poll(async () => (await deliveries()).rows.length, { timeout: 20_000 }).toBe(1);
    const delivered = (await deliveries()).rows;
    expect(delivered[0].recipient_id).toBe(event.assignee_id);
    expect((await db.query("SELECT state FROM outbox_events WHERE id=$1", [event.id])).rows[0].state).toBe("completed");
    await b.getByRole("button", { name: /^Notifications/ }).click();
    await expect(b.getByRole("dialog", { name: "Notifications" }).getByRole("link", { name: "Task status changed" })).toBeVisible();
    const queue = new Queue("worksphere-outbox", { connection: { host: "127.0.0.1", port: Number(process.env.TEST_REDIS_PORT), password: process.env.TEST_REDIS_PASSWORD } });
    try {
      const jobId = `outbox-${id(1)}-${event.id}`;
      await expect.poll(async () => (await queue.getJob(jobId))?.getState()).toBe("completed");
      const job = (await queue.getJob(jobId))!;
      const finished = job.finishedOn;
      await job.retry("completed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      await expect.poll(async () => {
        const retried = await queue.getJob(jobId);
        return retried && await retried.getState() === "completed" && retried.finishedOn !== finished;
      }).toBe(true);
    } finally { await queue.close(); }
    expect((await deliveries()).rows).toEqual(delivered);
    await integrity(2, 1);
    console.log("Integrated capstone: v1; competing PATCH 200/409; v2; one accepted update/activity/outbox; one assignee notification; completed-job redelivery preserves notification identity; losing draft retained.");
    const review = b.getByRole("region", { name: "Review a newer task version" });
    await expect(review).toBeVisible();
    await expect(review.getByText("Compare original version 1 with latest saved version 2.")).toBeVisible();
    // Check the complete memory draft, not only the conflicting title.
    await review.getByText("Review local draft", { exact: true }).click();
    const draft = review.locator("details");
    for (const value of ["Preserved B title", "Combined B description", "To do", "Medium", "Empty", "cobalt-owner", id(71)]) {
      await expect(draft.getByText(value, { exact: true }).first()).toBeVisible();
    }
    const titleComparison = review.locator("div.rounded-lg").filter({ has: b.getByRole("heading", { name: "Title", exact: true }) });
    for (const value of ["Fixture cobalt task", "Preserved B title", "Accepted A title"]) {
      await expect(titleComparison.getByText(value, { exact: true })).toBeVisible();
    }
    await expect(review.getByText("High", { exact: true })).toBeVisible();
    await review.getByLabel("Value for Title").selectOption("latest");
    await review.getByLabel("Value for Description").selectOption("local");
    let patches = 0;
    b.on("request", r => { if (r.method() === "PATCH") patches++; });
    await review.getByRole("button", { name: "Apply choices to draft" }).click();
    await expect(b.getByText(/Based on version 2/)).toBeVisible();
    expect(patches).toBe(0);
    await expect(b.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Accepted A title");
    await expect(b.getByRole("combobox", { name: "Priority", exact: true })).toHaveValue("HIGH");
    await expect(b.getByRole("textbox", { name: "Description", exact: true })).toHaveValue("Combined B description");
    expect((await save(b, 200, 2)).task.version).toBe(3);
    expect(patches).toBe(1);
    const final = await integrity(3, 2);
    expect(final.stored).toEqual({ version: 3, title: "Accepted A title", priority: "HIGH", description: "Combined B description" });
    expect(final.activity[1].delta).toEqual({ completedAt: { old: null, new: expect.any(String) }, status: { old: "TODO", new: "DONE" }, title: { old: "Fixture cobalt task", new: "Accepted A title" }, priority: { old: "MEDIUM", new: "HIGH" } });
    expect(final.activity[2].delta).toEqual({ description: { old: "", new: "Combined B description" } });
    for (const page of [a, b]) {
      await page.reload();
      await expect(page.getByRole("heading", { name: "Accepted A title", exact: true })).toBeVisible();
      await expect(page.getByText("Combined B description", { exact: true })).toBeVisible();
      await expect(page.locator("dd").filter({ hasText: /^3$/ })).toBeVisible();
      await expect(page.locator("dd").filter({ hasText: /^High$/ })).toBeVisible();
      await expect(page.getByText("Task updated · Version 3", { exact: true })).toBeVisible();
    }
    console.log("Concurrency: PATCH 200 v2; PATCH 409 CONFLICT (still v2); apply 0 PATCH; PATCH 200 v3; DB: 2 updates, activity v1/v2/v3, 3 matching outbox events.");
  } finally { await aContext.close(); await bContext.close(); await cleanContext.close(); }
});

test("authentication: protected routes, invalid login, restoration, actual refresh and logout", async ({ page, context }) => {
  await page.goto(task);
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Email", { exact: true }).fill("invalid@example.test");
  await page.getByLabel("Password", { exact: true }).fill("invalid-synthetic-password");
  const invalid = page.waitForResponse(r => r.url().endsWith("/auth/login"));
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  expect((await invalid).status()).toBe(401);
  await login(page, "cobalt-owner");
  await page.reload();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
  // Stop workspace requests before expiring the cookie and starting restoration.
  await page.goto("about:blank");
  // Remove only the access cookie to exercise real refresh with a valid refresh cookie.
  await context.clearCookies({ name: "ws_access" });
  const refreshed = page.waitForResponse(r => r.url().endsWith("/auth/refresh"));
  await page.goto("/login");
  expect((await refreshed).status()).toBe(204);
  await expect(page).toHaveURL(/\/api\/workspace/);
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto(task); await expect(page).toHaveURL(/\/login/);
});

async function deniedMutation(page: Page, path: string, body: object) {
  return page.evaluate(async ({ path, body }) => {
    const csrf = document.cookie.split("; ").find(c => c.startsWith("ws_csrf="))?.slice(8) ?? "";
    const r = await fetch(path, { method: "PATCH", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
    return r.status;
  }, { path, body });
}

test("role boundaries: assigned member, auditor and platform admin without membership", async ({ browser }) => {
  for (const name of ["assigned", "auditor", "platform-admin"]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage(); await login(page, name);
      if (name === "assigned") {
        await openEditor(page, `${project}/tasks/${id(84)}`);
        await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
        await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("IN_PROGRESS");
        expect((await save(page, 200, 1, taskApi.replace(id(81), id(84)))).task.status).toBe("IN_PROGRESS");
        expect(await deniedMutation(page, taskApi.replace(id(81), id(84)), { expectedVersion: 2, title: "Forbidden" })).toBe(403);
      } else {
        await page.goto(task);
        if (name === "auditor") await expect(page.getByRole("heading", { name: "Activity history" })).toBeVisible();
        else await expect(page.getByText(/not available|not have access|no longer available/i)).toBeVisible();
        await expect(page.getByRole("button", { name: "Edit task", exact: true })).toHaveCount(0);
        expect(await deniedMutation(page, taskApi, { expectedVersion: 3, title: "Forbidden" })).toBe(name === "auditor" ? 403 : 404);
      }
    } finally { await context.close(); }
  }
});

test("tenant isolation and organization switching", async ({ page }) => {
  await login(page, "cobalt-owner");
  const foreignTask = task.replace(id(1), id(2)).replace(id(61), id(62)).replace(id(81), id(82));
  await page.goto(foreignTask);
  await expect(page.getByText(/not available|not have access|no longer available/i)).toBeVisible();
  await expect(page.getByText("Fixture willow task", { exact: true })).toHaveCount(0);
  expect((await page.request.get(taskApi.replace(id(1), id(2)).replace(id(61), id(62)).replace(id(81), id(82)))).status()).toBe(404);
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await submitLogin(page, "shared");
  await page.getByLabel("Current organization").selectOption(id(2));
  await expect(page.getByRole("heading", { name: "Welcome to Fixture willow", exact: true })).toBeVisible();
  await page.getByLabel("Current organization").selectOption(id(1));
  await page.getByRole("link", { name: /Fixture cobalt project/ }).click();
  await expect(page.getByRole("heading", { name: "Fixture cobalt project", exact: true })).toBeVisible();
});

test("owner creates project, milestone and task; desktop/mobile and keyboard", async ({ page }, testInfo) => {
  const events = addWorkflowDiagnostics(page);
  try {
    await login(page, "workflow-owner");
    await page.evaluate(() => { Reflect.set(window, "workflowNavigationMarker", true); });
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await page.getByRole("link", { name: "New project", exact: true }).click();
    await page.getByLabel("Project key", { exact: true }).fill("BROWSER");
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Browser project");
    const projectCreated = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith("/projects") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    expect((await projectCreated).status()).toBe(201);
    await expect(page.getByRole("heading", { name: "Browser project", exact: true })).toBeVisible();
    await page.getByLabel("Milestone title", { exact: true }).fill("Browser milestone");
    await page.getByRole("button", { name: "Add milestone", exact: true }).click();
    await expect(page.getByRole("link", { name: "Browser milestone", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "New task", exact: true }).click();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Browser task");
    await page.getByRole("textbox", { name: "Description", exact: true }).fill("Synthetic task notes");
    await page.getByRole("combobox", { name: "Milestone", exact: true }).selectOption({ label: "Browser milestone" });
    const taskCreated = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith("/tasks") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Create task", exact: true }).click();
    expect((await taskCreated).status()).toBe(201);
    await expect(page.getByRole("heading", { name: "Browser task", exact: true })).toBeVisible();
    await expect(page.getByText("Task created · Version 1", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, "workflowNavigationMarker"))).toBe(true);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole("button", { name: "Edit task", exact: true }).click();
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      await title.focus(); await page.keyboard.press("Tab");
      await expect(page.getByRole("textbox", { name: "Description", exact: true })).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole("button", { name: "Cancel editing" }).click();
    }
    await page.getByRole("button", { name: "Open main navigation" }).click();
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await expect(page.getByRole("link", { name: /Browser project/ })).toBeVisible();
    console.log(`Workflow diagnostics: ${JSON.stringify(events)}`);
    expect(events.filter(event => event.type === "http-response" && event.detail.startsWith("GET 429"))).toEqual([]);
  } catch (error) {
    await attachWorkflowDiagnostics(page, testInfo, events);
    throw error;
  }
});

test("owner manages grants while a manager assigns a task and a revoked member loses the open view", async ({ browser }) => {
  const owner = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const manager = await browser.newPage();
  const member = await browser.newPage();
  try {
    await login(owner, "cobalt-owner");
    await owner.goto(`/api/workspace/organizations/${id(1)}/projects/new`);
    await owner.getByLabel("Project key").fill("ACCESS-E2E");
    await owner.getByLabel("Title", { exact: true }).fill("Access journey");
    await owner.getByRole("button", { name: "Create project" }).click();
    await owner.getByRole("button", { name: "Manage project access" }).click();
    const url = owner.url();
    const panel = owner.getByRole("region", { name: "Grant access" });
    const grant = async (name: string, role: string) => {
      await panel.getByLabel("Find organization members").fill(name);
      await panel.getByRole("button", { name: "Search" }).click();
      await panel.getByLabel("Eligible member").selectOption({ label: name + " · " + role });
      await panel.getByRole("button", { name: "Grant project access" }).click();
      await expect(owner.getByRole("button", { name: "Revoke access for " + name })).toBeVisible();
    };
    await grant("shared", "manager");
    await login(manager, "shared");
    await manager.goto(url);
    await expect(manager.getByRole("heading", { name: "Access journey" })).toBeVisible();
    await expect(manager.getByRole("button", { name: "Manage project access" })).toHaveCount(0);
    expect(await manager.evaluate(async () => {
      const path = location.pathname.replace("/api/workspace/", "/api/v1/") + "/grants";
      return (await fetch(path)).status;
    })).toBe(403);
    await manager.getByRole("link", { name: "New task" }).click();
    const picker = manager.getByRole("combobox", { name: "Assignee", exact: true });
    await expect(picker.locator("option", { hasText: "shared" })).toHaveCount(1);
    await expect(picker.locator("option", { hasText: "Assigned member" })).toHaveCount(0);
    await grant("Assigned member", "member");
    expect(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await picker.selectOption({ label: "Assigned member" });
    await manager.getByLabel("Title", { exact: true }).fill("Delegated work");
    await manager.getByRole("button", { name: "Create task" }).click();
    await expect(manager.getByText("Assigned member", { exact: true })).toBeVisible();
    await login(member, "assigned");
    await member.goto(manager.url());
    await expect(member.getByRole("heading", { name: "Delegated work" })).toBeVisible();
    await manager.getByRole("button", { name: "Edit task" }).click();
    await expect(picker).toHaveValue(/.+/);
    const revoke = owner.getByRole("button", { name: "Revoke access for Assigned member" });
    await revoke.click();
    const dialog = owner.getByRole("dialog", { name: /Assigned member/ });
    await expect(dialog).toBeVisible();
    await owner.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await revoke.click();
    await dialog.getByRole("button", { name: "Confirm revocation" }).click();
    await expect(revoke).toHaveCount(0);
    await expect(member.getByText("This task is no longer available to you.")).toBeVisible();
    await expect(member.getByText("Delegated work")).toHaveCount(0);
    await expect(picker).toHaveValue("");
    await expect(picker.locator("option", { hasText: "Assigned member" })).toHaveCount(0);
    await expect(manager.getByText("Task assignment removed · Version 2")).toBeVisible();
    await member.goto(`${project}/tasks/${id(84)}`);
    await expect(member.getByRole("heading", { name: "Assigned task", exact: true })).toBeVisible();
    await expect(member.getByRole("button", { name: "Edit task" })).toBeVisible();
  } finally {
    await Promise.all([owner.close(), manager.close(), member.close()]);
  }
});

test("pages project work, updates a milestone live, and edits a one-level subtask", async ({ browser }) => {
  const ownerPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const auditorPage = await browser.newPage();
  const path = `/api/workspace/organizations/${id(1)}/projects/${id(710)}`;
  const longTitle = "Release".repeat(25);
  try {
    await login(ownerPage, "work-directory-owner");
    await ownerPage.goto(path);
    const tasks = ownerPage.getByRole("region", { name: "Tasks", exact: true });
    await expect(tasks.getByRole("link", { name: "Directory task 20", exact: true })).toBeVisible();
    await expect(tasks.getByRole("link", { name: "Directory task 22", exact: true })).toHaveCount(0);
    await tasks.getByRole("button", { name: "Load more tasks", exact: true }).click();
    await expect(tasks.getByRole("link", { name: "Directory task 22", exact: true })).toBeVisible();
    await expect(tasks.getByRole("link", { name: "Directory task 1", exact: true })).toBeVisible();
    await tasks.locator("summary").getByText("Filters", { exact: true }).click();
    await tasks.getByLabel("Filter tasks by status").selectOption("TODO");
    await tasks.getByLabel("Filter tasks by priority").selectOption("HIGH");
    await tasks.getByLabel("Filter tasks by overdue status").selectOption("true");
    await tasks.getByLabel("Filter tasks by parent").selectOption("none");
    await tasks.getByLabel("Filter tasks by assignee").selectOption("none");
    const milestones = ownerPage.getByRole("region", { name: "Milestones", exact: true });
    await milestones.getByRole("button", { name: "Load more milestones" }).click();
    await expect(milestones.getByRole("link", { name: "Later milestone", exact: true })).toBeVisible();
    await tasks.getByLabel("Filter tasks by milestone").selectOption({ label: "Later milestone" });
    await expect(tasks.getByRole("link", { name: "Directory task 22", exact: true })).toHaveCount(0);
    await tasks.getByRole("button", { name: "Load more tasks" }).click();
    await expect(tasks.getByRole("link", { name: "Directory task 22", exact: true })).toBeVisible();
    await expect(tasks.getByText("All tasks loaded.")).toBeVisible();
    await tasks.getByLabel("Filter tasks by status").selectOption("DONE");
    await expect(tasks.getByText("No tasks match the current filters.")).toBeVisible();
    await tasks.getByRole("button", { name: "Clear filters" }).click();

    await login(auditorPage, "work-directory-auditor");
    const milestonePath = `${path}/milestones/${id(745)}`;
    await auditorPage.goto(milestonePath);
    await expect(auditorPage.getByRole("heading", { name: "Later milestone", exact: true })).toBeVisible();
    await expect(auditorPage.getByRole("button", { name: "Edit milestone" })).toHaveCount(0);
    const denied = await auditorPage.evaluate(async url => {
      const csrf = document.cookie.split("; ").find(part => part.startsWith("ws_csrf="))?.slice(8) ?? "";
      const response = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ title: "Rejected auditor update" }) });
      return { status: response.status, code: (await response.json()).error?.code };
    }, milestonePath.replace("/api/workspace/", "/api/v1/"));
    expect(denied).toEqual({ status: 403, code: "FORBIDDEN" });
    await milestones.getByRole("link", { name: "Later milestone", exact: true }).click();
    await ownerPage.getByRole("button", { name: "Edit milestone" }).click();
    await ownerPage.getByLabel("Milestone title", { exact: true }).fill(longTitle);
    await ownerPage.getByLabel("Due date", { exact: true }).fill("2027-02-01");
    await ownerPage.getByRole("button", { name: "Save milestone" }).click();
    await expect(ownerPage.getByText("Milestone saved.")).toBeVisible();
    await expect(auditorPage.getByRole("heading", { name: longTitle, exact: true })).toBeVisible();
    const due = auditorPage.locator('time[datetime="2027-02-01"]');
    const formatted = await auditorPage.evaluate(() => new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium", timeZone: "UTC",
    }).format(new Date("2027-02-01T00:00:00Z")));
    await expect(due).toBeVisible();
    await expect(due).toHaveText(formatted);
    expect(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(ownerPage.getByRole("region", { name: "Milestone tasks" }).getByRole("link", { name: "Directory task 20", exact: true })).toBeVisible();

    await ownerPage.getByRole("link", { name: "Back to project" }).click();
    await ownerPage.getByRole("link", { name: "New task", exact: true }).click();
    await ownerPage.getByRole("textbox", { name: "Title", exact: true }).fill("Directory parent");
    await ownerPage.getByRole("button", { name: "Create task", exact: true }).click();
    await expect(ownerPage.getByRole("heading", { name: "Directory parent" })).toBeVisible();
    const parentPath = ownerPage.url();
    await auditorPage.goto(parentPath);
    await expect(auditorPage.getByText("No subtasks yet.")).toBeVisible();
    await expect(auditorPage.getByRole("link", { name: "New subtask" })).toHaveCount(0);
    await ownerPage.getByRole("link", { name: "New subtask" }).click();
    await expect(ownerPage.getByText(/Parent task.*Directory parent/)).toBeVisible();
    await ownerPage.getByRole("textbox", { name: "Title", exact: true }).fill("Directory child");
    await ownerPage.getByRole("button", { name: "Create subtask", exact: true }).click();
    await expect(ownerPage.getByRole("heading", { name: "Directory child" })).toBeVisible();
    await expect(auditorPage.getByRole("link", { name: "Directory child" })).toBeVisible();
    await expect(ownerPage.getByRole("link", { name: "New subtask" })).toHaveCount(0);
    await ownerPage.getByRole("button", { name: "Edit task" }).click();
    await ownerPage.getByLabel("Priority", { exact: true }).selectOption("URGENT");
    await ownerPage.getByRole("button", { name: "Save changes" }).click();
    await expect(ownerPage.getByText("Task saved.")).toBeVisible();
    await expect(ownerPage.getByText(/Task updated · Version 2/)).toBeVisible();
    await ownerPage.getByRole("link", { name: "Directory parent" }).click();
    await expect(ownerPage).toHaveURL(parentPath);
    const subtasks = ownerPage.getByRole("region", { name: "Subtasks" });
    await expect(subtasks.getByText("Urgent", { exact: true })).toBeVisible();
    await subtasks.getByRole("link", { name: "Directory child" }).click();
    await expect(ownerPage.getByRole("heading", { name: "Directory child" })).toBeVisible();
    expect(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await ownerPage.close();
    await auditorPage.close();
  }
});
