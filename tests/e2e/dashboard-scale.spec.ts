import { writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { test, expect } from "./test-fixtures.js";
import { localDatabase } from "../../services/api/prisma/targets.js";

test("dashboard request bounds hold across one and 106 grants", async ({ page }, testInfo) => {
  const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
  const db = new Pool({ connectionString: url.href, max: 1 });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill("assigned@example.test");
    await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Assigned work" })).toBeVisible();
    // Login can legitimately probe auth/me and refresh before a session exists.
    page.on("console", entry => { if (entry.type() === "error") errors.push(entry.text()); });
    const { id: member, organization_id: org } = (await db.query(
      "SELECT m.id,m.organization_id FROM memberships m JOIN users u ON m.user_id=u.id WHERE u.normalized_email=$1", ["assigned@example.test"])).rows[0];
    async function measure() {
      const paths: string[] = [];
      const record = (r: import("@playwright/test").Request) => {
        const path = new URL(r.url()).pathname;
        if (path.startsWith(`/api/v1/organizations/${org}/`)) paths.push(path.split(org + "/")[1]);
      };
      page.on("request", record);
      await page.reload();
      await expect(page.getByRole("region", { name: "Assigned tasks" }).getByRole("link", { name: "Assigned task", exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: "Your projects" }).getByRole("link").first()).toBeVisible();
      page.off("request", record);
      expect(paths.some(path => path.startsWith("projects/"))).toBe(false);
      for (const route of ["dashboard", "assigned-tasks", "projects"]) {
        const count = paths.filter(path => path === route).length;
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(2);
      }
      return paths;
    }
    const small = await measure();
    await db.query(`WITH added AS (INSERT INTO projects (organization_id,project_key,title)
      SELECT $1::uuid,'SCALE-' || n,'Delivery stream ' || n FROM generate_series(1,105) n RETURNING id)
      INSERT INTO project_memberships (organization_id,project_id,member_id) SELECT $1,id,$2 FROM added`, [org,member]);
    const large = await measure();
    const evidence = testInfo.outputPath("requests.json");
    await writeFile(evidence, JSON.stringify({ oneProject: small, projects106: large }, null, 2));
    await testInfo.attach("requests", { path: evidence, contentType: "application/json" });
    const directory = page.getByRole("region", { name: "Your projects" });
    await directory.getByRole("button", { name: "Next" }).click();
    await expect(directory.getByText("Page 2")).toBeVisible();
    await directory.getByRole("searchbox").fill("SCALE-105");
    await expect(directory.getByRole("link", { name: /Delivery stream 105/ })).toBeVisible();
    await expect(directory.getByRole("link")).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally { await db.end(); }
});
