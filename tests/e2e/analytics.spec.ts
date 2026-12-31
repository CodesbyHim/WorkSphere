import { expect, test } from "./test-fixtures.js";
import type { Page } from "@playwright/test";
import { Pool } from "pg";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
test.afterAll(async () => { await db.end(); });

async function login(page: Page, name: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/api\/workspace/);
}

test("real analytics refresh retries, persists known metrics, and revalidates tenant access", async ({ browser }, testInfo) => {
  const project = (await db.query<{ id: string }>(
    "SELECT id FROM projects WHERE organization_id=$1 AND project_key='ANALYTICS-E2E'",
    [id(1)],
  )).rows[0];
  expect(project?.id).toBeTruthy();
  const projectPath = `/api/workspace/organizations/${id(1)}/projects/${project.id}`;
  const analyticsPath = `/api/v1/organizations/${id(1)}/projects/${project.id}/analytics`;
  const page = await browser.newPage();
  const managerPage = await browser.newPage();
  const foreignPage = await browser.newPage();
  try {
    await login(page, "cobalt-owner");
    await page.goto(projectPath);
    await expect(page.getByRole("button", { name: "Refresh analytics" })).toBeVisible();
    const refreshResponse = page.waitForResponse(response =>
      response.url().endsWith("/analytics/refresh") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Refresh analytics" }).click();
    const createdResponse = await refreshResponse;
    expect(createdResponse.status()).toBe(200);
    const created = await createdResponse.json();
    expect(created.job.state).toBe("pending");

    await expect.poll(async () => {
      const row = await db.query<{ state: string; attempts: number; result: Record<string, unknown> | null; as_of: Date | null; computed_at: Date | null }>(
        "SELECT state,attempts,result,as_of,computed_at FROM analytics_jobs WHERE id=$1",
        [created.job.id],
      );
      return row.rows[0];
    }, { timeout: 20_000 }).toMatchObject({
      state: "completed",
      attempts: 2,
      result: {
        health: {
          completionPercentage: 50,
          statusDistribution: { TODO: 2, DONE: 2 },
          overdueIncomplete: 1,
          taskCount: 4,
        },
        workload: { unassigned: { open: 2, overdue: 1 } },
        cycleTime: { count: 1, missingHistoryCount: 1, unit: "seconds" },
        delivery: { completedCount: 2, onTimeCount: 1, lateCount: 1, withoutDueDateCount: 0 },
      },
    });

    await expect(page.getByText("50.0%", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("1 overdue incomplete of 4 tasks")).toBeVisible();
    await expect(page.getByText(/Unassigned: 2 open · 1 overdue/)).toBeVisible();
    await expect(page.getByText(/Sample size: 1/)).toBeVisible();
    await expect(page.getByText(/2 completed/)).toBeVisible();
    await expect(page.getByText(/Snapshot \d{4}-\d{2}-\d{2} · computed/)).toBeVisible();
    const analytics = page.getByRole("region", { name: "Project analytics" });
    await expect(analytics.getByRole("progressbar", { name: "Task completion" })).toHaveAttribute("value", "50");
    await page.setViewportSize({ width: 1440, height: 900 });
    await analytics.screenshot({ path: testInfo.outputPath("analytics-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await analytics.screenshot({ path: testInfo.outputPath("analytics-mobile.png") });

    const repeatedResponse = page.waitForResponse(response =>
      response.url().endsWith("/analytics/refresh") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Refresh analytics" }).click();
    const repeated = await (await repeatedResponse).json();
    expect(repeated).toMatchObject({ repeated: true, job: { id: created.job.id, state: "completed" } });
    expect(await db.query("SELECT id FROM analytics_jobs WHERE organization_id=$1 AND project_id=$2 AND snapshot_date=$3::date AND metric_version=1",
      [id(1), project.id, created.job.snapshotDate])).toMatchObject({ rows: [{ id: created.job.id }] });

    await login(managerPage, "shared");
    const managerRead = await managerPage.evaluate(async path => {
      const response = await fetch(path, { credentials: "include", cache: "no-store" });
      return { status: response.status, body: await response.json() };
    }, analyticsPath);
    expect(managerRead.status).toBe(200);
    expect(managerRead.body.result.health.completionPercentage).toBe(50);

    const revokeStatus = await page.evaluate(async path => {
      const token = document.cookie.split("; ").find(value => value.startsWith("ws_csrf="))?.slice(8) ?? "";
      const response = await fetch(path, {
        method: "DELETE",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(token) },
        body: JSON.stringify({ expectedGrantedAt: (await (await fetch(path.slice(0, path.lastIndexOf("/")))).json())
          .data.find((row: { memberId: string }) => path.endsWith("/" + row.memberId)).grantedAt }),
      });
      return response.status;
    }, `/api/v1/organizations/${id(1)}/projects/${project.id}/grants/${id(23)}`);
    expect(revokeStatus).toBe(204);
    expect(await managerPage.evaluate(async path => (await fetch(path, { credentials: "include" })).status, analyticsPath)).toBe(404);

    await login(foreignPage, "willow-owner");
    expect(await foreignPage.evaluate(async path => (await fetch(path, { credentials: "include" })).status, analyticsPath)).toBe(404);

    const failureProof = await page.request.get("http://127.0.0.1:8000/__test__/failure-consumed");
    expect(await failureProof.json()).toEqual({ consumed: true });
  } finally {
    await Promise.all([page.close(), managerPage.close(), foreignPage.close()]);
  }
});
