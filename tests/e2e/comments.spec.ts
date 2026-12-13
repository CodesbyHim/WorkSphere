import { expect, test } from "./test-fixtures.js";
import type { Page } from "@playwright/test";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const task = `/api/workspace/organizations/${id(1)}/projects/${id(61)}/tasks/${id(81)}`;

async function login(page: Page, name: string) {
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await page.goto(task);
  await expect(page.getByRole("heading", { name: "Comments" })).toBeVisible();
}

test("task comments reconcile across writer, owner and auditor sessions", async ({ browser }) => {
  const writerContext = await browser.newContext(), ownerContext = await browser.newContext(), auditorContext = await browser.newContext();
  try {
    const writer = await writerContext.newPage(), owner = await ownerContext.newPage(), auditor = await auditorContext.newPage();
    await login(writer, "shared"); await login(owner, "cobalt-owner"); await login(auditor, "auditor");
    await expect(auditor.getByLabel("Add a comment")).toHaveCount(0);
    await writer.getByLabel("Add a comment").fill("Browser comment one");
    await writer.getByRole("button", { name: "Post comment" }).click();
    await expect(owner.getByText("Browser comment one")).toBeVisible();
    await expect(auditor.getByText("Browser comment one")).toBeVisible();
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
