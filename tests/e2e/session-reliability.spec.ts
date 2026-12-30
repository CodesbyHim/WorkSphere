import { test, expect } from "./test-fixtures.js";

test("two tabs share one refresh rotation and logout invalidates both", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const first = await context.newPage();
    const second = await context.newPage();
    await first.goto("/login");
    await first.getByLabel("Email", { exact: true }).fill("cobalt-owner@example.test");
    await first.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
    await first.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(first).toHaveURL(/\/api\/workspace/);
    await second.goto("/api/workspace");
    await expect(second.getByRole("button", { name: "Account menu" })).toBeVisible();

    // Stop workspace requests before expiring the shared cookie. Otherwise a
    // background refresh can rotate it just as goto unloads its response owner.
    await Promise.all([first.goto("about:blank"), second.goto("about:blank")]);
    await context.clearCookies({ name: "ws_access" });
    const refreshes: number[] = [];
    for (const page of [first, second]) page.on("response", response => {
      if (response.url().endsWith("/auth/refresh")) refreshes.push(response.status());
    });
    await Promise.all([first.goto("/login"), second.goto("/login")]);
    await expect(first).toHaveURL(/\/api\/workspace/);
    await expect(second).toHaveURL(/\/api\/workspace/);
    expect(refreshes).toEqual([204]);
    await expect(first.getByRole("button", { name: "Account menu" })).toBeVisible();
    await expect(second.getByRole("button", { name: "Account menu" })).toBeVisible();

    await first.getByRole("button", { name: "Account menu" }).click();
    await first.getByRole("button", { name: "Sign out" }).click();
    await expect(first).toHaveURL(/\/login/);
    await expect(second).toHaveURL(/\/login/);
  } finally {
    await context.close();
  }
});
