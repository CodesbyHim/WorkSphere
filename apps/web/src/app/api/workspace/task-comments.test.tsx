import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { TaskComments } from "./task-comments";
import { WorkspaceQueryProvider } from "./workspace-query";

vi.mock("@/lib/auth-client", () => ({ apiRequest: vi.fn(), getSessionGeneration: () => 0,
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));
const request = vi.mocked(apiRequest);
const scope = { organizationId: "org", projectId: "project", taskId: "task" };
const owner = { id: "owner", role: "owner" } as const;
const author = { id: "author", role: "member" } as const;
const comment = { id: "c1", body: "<b>Hello</b>\nhttps://example.test/long", version: 1,
  createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z", editedAt: null, deletedAt: null,
  author: { memberId: "author", displayName: "Example Author" } };
const page = (data: unknown[] = [comment], nextCursor: string | null = null) => ({ data, nextCursor });
const mount = (membership: typeof owner | typeof author | { id: string; role: "auditor" }) => render(
  <WorkspaceQueryProvider userId="synthetic"><TaskComments {...scope} membership={membership} /></WorkspaceQueryProvider>);
beforeEach(() => request.mockReset());
afterEach(cleanup);

it("renders plain text and deleted placeholders with role-specific controls", async () => {
  request.mockResolvedValue(page());
  const view = mount(author);
  await screen.findByText(/<b>Hello<\/b>/);
  expect(document.querySelector("b")).toBeNull();
  expect(screen.getByRole("button", { name: "Edit comment" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Moderate comment" })).toBeNull();
  view.unmount();
  request.mockResolvedValue(page([{ ...comment, body: null, deletedAt: comment.updatedAt }]));
  mount({ id: "auditor", role: "auditor" });
  await screen.findByText("Comment deleted.");
  expect(screen.queryByLabelText("Add a comment")).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit comment" })).toBeNull();
});

it("validates and preserves a failed creation draft", async () => {
  request.mockImplementation(async (_path, method) => method === "POST" ? Promise.reject(new ApiError(500, "FAILED")) : page([]));
  mount(author);
  await screen.findByText("No comments yet.");
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await screen.findByText("Enter 1–5,000 characters.");
  const input = screen.getByLabelText("Add a comment") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await screen.findByText("Could not post the comment. Your draft is preserved.");
  expect(input.value).toBe("draft");
});

it("uses the reviewed comment version and preserves a conflict draft", async () => {
  let current = comment;
  request.mockImplementation(async (_path, method) => {
    if (method === "PATCH") { current = { ...comment, body: "Someone else edited", version: 2 }; throw new ApiError(409, "CONFLICT"); }
    return page([current]);
  });
  mount(author);
  await screen.findByText(/<b>Hello<\/b>/);
  fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  const dialog = screen.getByRole("dialog", { name: "Edit comment" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Comment text" }), { target: { value: "My draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
  await screen.findByText(/This comment changed/);
  expect((within(dialog).getByRole("textbox", { name: "Comment text" }) as HTMLTextAreaElement).value).toBe("My draft");
  expect(request.mock.calls.find(([, method]) => method === "PATCH")?.[2]).toEqual({ expectedVersion: 1, body: "My draft" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Use current version for my draft" })).toBeTruthy());
});

it("dismisses the non-modal comment editor with Escape and restores focus", async () => {
  request.mockResolvedValue(page());
  mount(author);
  const trigger = await screen.findByRole("button", { name: "Edit comment" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Edit comment" });
  const editor = within(dialog).getByRole("textbox", { name: "Comment text" });
  expect(document.activeElement).toBe(editor);
  fireEvent.keyDown(editor, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit comment" })).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it("requires a reason for owner moderation and sends the reviewed version", async () => {
  request.mockImplementation(async (_path, method) => method === "POST" ? { comment: { ...comment, body: null } } : page());
  vi.spyOn(window, "confirm").mockReturnValue(true);
  mount(owner);
  fireEvent.click(await screen.findByRole("button", { name: "Moderate comment" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm moderation" }));
  await screen.findByText("Enter 1–500 characters.");
  const dialog = screen.getByRole("dialog", { name: "Moderate comment" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Moderation reason" }), { target: { value: "Policy" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm moderation" }));
  await waitFor(() => expect(request.mock.calls.find(([path]) => path.includes("/moderation"))?.[2])
    .toEqual({ expectedVersion: 1, reason: "Policy" }));
});

it("keeps the first page on a failed continuation, then deduplicates retry rows", async () => {
  let next = 0;
  request.mockImplementation(async path => {
    if (!path?.includes("cursor=")) return page([comment], "next");
    if (++next === 1) throw new ApiError(500, "UNAVAILABLE");
    return page([comment, { ...comment, id: "c2", body: "Later comment" }]);
  });
  mount({ id: "auditor", role: "auditor" });
  await screen.findByText(/<b>Hello<\/b>/);
  fireEvent.click(screen.getByRole("button", { name: "Load more comments" }));
  await screen.findByText("Could not load comments.");
  expect(screen.getByText(/<b>Hello<\/b>/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry comments" }));
  await screen.findByText("Later comment");
  expect(screen.getAllByText(/<b>Hello<\/b>/)).toHaveLength(1);
});

it("counts supplementary characters once and blocks a 5,001-character draft", async () => {
  request.mockResolvedValue(page([]));
  mount(author);
  await screen.findByText("No comments yet.");
  const input = screen.getByLabelText("Add a comment");
  fireEvent.change(input, { target: { value: "😀".repeat(5001) } });
  expect(screen.getByText("5001 / 5,000 characters")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await screen.findByText("Enter 1–5,000 characters.");
  expect(request.mock.calls.some(([, method]) => method === "POST")).toBe(false);
});

it("accepts a valid surrogate pair and rejects unpaired surrogates", async () => {
  request.mockImplementation(async (_path, method) => method === "POST" ? { comment } : page([]));
  mount(author);
  await screen.findByText("No comments yet.");
  const input = screen.getByLabelText("Add a comment");
  fireEvent.change(input, { target: { value: "😀" } });
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await waitFor(() => expect(request.mock.calls.some(([, method]) => method === "POST")).toBe(true));
  for (const value of ["a\uD800", "a\uDC00"]) {
    request.mockClear();
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
    await screen.findByText("Enter 1–5,000 characters.");
    expect(request.mock.calls.some(([, method]) => method === "POST")).toBe(false);
  }
});

it("drops comment controls and drafts when write permission is lost", async () => {
  request.mockResolvedValue(page());
  const view = mount(author);
  await screen.findByText(/<b>Hello<\/b>/);
  fireEvent.change(screen.getByLabelText("Add a comment"), { target: { value: "private draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  view.rerender(<WorkspaceQueryProvider userId="synthetic"><TaskComments {...scope} membership={{ id: "author", role: "auditor" }} /></WorkspaceQueryProvider>);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit comment" })).toBeNull());
  expect(screen.queryByLabelText("Add a comment")).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete comment" })).toBeNull();
});
