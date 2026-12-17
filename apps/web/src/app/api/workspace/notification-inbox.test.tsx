import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationInbox } from "./notification-inbox";

const { apiRequest, live } = vi.hoisted(() => ({ apiRequest: vi.fn(), live: { listener: null as null | ((hint: { organizationId: string; type: string }) => void) } }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));
vi.mock("./live-events", () => ({ useLiveHint: (listener: typeof live.listener) => { live.listener = listener; } }));
const org = "00000000-0000-4000-8000-000000000001", project = "00000000-0000-4000-8000-000000000002", task = "00000000-0000-4000-8000-000000000003";
const item = { id: "00000000-0000-4000-8000-000000000004", kind: "task.status_changed", createdAt: "2026-01-01T00:00:00Z", readAt: null, dismissedAt: null, projectId: project, taskId: task };

beforeEach(() => { apiRequest.mockReset(); live.listener = null; });
afterEach(() => cleanup());

it("reconciles count and list after independent read and dismiss actions", async () => {
  let read = false, dismissed = false;
  apiRequest.mockImplementation((path: string, method?: string) => {
    if (method === "POST") { if (path.endsWith("/read")) read = true; if (path.endsWith("/dismiss")) dismissed = true; return Promise.resolve({ notification: { ...item, readAt: read ? "2026-01-02" : null, dismissedAt: dismissed ? "2026-01-03" : null } }); }
    if (path.endsWith("/unread-count")) return Promise.resolve({ count: read || dismissed ? 0 : 1 });
    return Promise.resolve({ data: dismissed ? [] : [{ ...item, readAt: read ? "2026-01-02" : null }], nextCursor: null });
  });
  render(<NotificationInbox organizationId={org} />);
  await screen.findByRole("button", { name: "Notifications (1 unread)" });
  fireEvent.click(screen.getByRole("button", { name: "Notifications (1 unread)" }));
  const inbox = await screen.findByRole("dialog", { name: "Notifications" });
  expect(inbox.getAttribute("aria-modal")).toBe("false");
  await within(inbox).findByRole("button", { name: "Mark read" });
  fireEvent.click(within(inbox).getByRole("button", { name: "Mark read" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Notifications" })).toBeTruthy());
  expect(within(inbox).queryByRole("button", { name: "Mark read" })).toBeNull();
  fireEvent.click(within(inbox).getByRole("button", { name: "Dismiss" }));
  await within(inbox).findByText("No notifications.");
  expect(apiRequest).toHaveBeenCalledWith(`organizations/${org}/notifications/${item.id}/read`, "POST", {});
  expect(apiRequest).toHaveBeenCalledWith(`organizations/${org}/notifications/${item.id}/dismiss`, "POST", {});
});

it("keeps a notification visible when its mutation fails", async () => {
  apiRequest.mockImplementation((path: string, method?: string) => method === "POST" ? Promise.reject(new Error("offline")) :
    path.endsWith("/unread-count") ? Promise.resolve({ count: 1 }) : Promise.resolve({ data: [item], nextCursor: null }));
  render(<NotificationInbox organizationId={org} />);
  await screen.findByRole("button", { name: "Notifications (1 unread)" });
  fireEvent.click(screen.getByRole("button", { name: "Notifications (1 unread)" }));
  const inbox = await screen.findByRole("dialog", { name: "Notifications" });
  fireEvent.click(await within(inbox).findByRole("button", { name: "Dismiss" }));
  await within(inbox).findByText("Could not update the notification. Try again.");
  expect(within(inbox).getByRole("link", { name: "Task status changed" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Notifications (1 unread)" })).toBeTruthy();
});

it("renders both reminder labels and workflow notifications with authorized task links", async () => {
  const reminders = [
    { ...item, id: "00000000-0000-4000-8000-000000000005", kind: "task.due_today" },
    { ...item, id: "00000000-0000-4000-8000-000000000006", kind: "task.overdue", readAt: "2026-01-02T00:00:00Z" },
  ];
  apiRequest.mockImplementation((path: string) => Promise.resolve(path.endsWith("/unread-count") ? { count: 2 } :
    { data: [item, ...reminders], nextCursor: null }));
  render(<NotificationInbox organizationId={org} />);
  fireEvent.click(await screen.findByRole("button", { name: "Notifications (2 unread)" }));
  const inbox = await screen.findByRole("dialog", { name: "Notifications" });
  for (const label of ["Task status changed", "Task due today", "Task overdue"]) {
    expect((await within(inbox).findByRole("link", { name: label })).getAttribute("href"))
      .toBe(`/api/workspace/organizations/${org}/projects/${project}/tasks/${task}`);
  }
  expect(within(inbox).getAllByRole("time")).toHaveLength(3);
  expect(within(inbox).getAllByRole("button", { name: "Mark read" })).toHaveLength(2);
});

it("refetches the authoritative reminder inbox after a notification invalidation", async () => {
  let changed = false;
  const reminder = { ...item, kind: "task.due_today" };
  apiRequest.mockImplementation((path: string) => Promise.resolve(path.endsWith("/unread-count") ? { count: changed ? 1 : 0 } :
    { data: changed ? [reminder] : [], nextCursor: null }));
  render(<NotificationInbox organizationId={org} />);
  fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
  const inbox = await screen.findByRole("dialog", { name: "Notifications" });
  await within(inbox).findByText("No notifications.");
  changed = true;
  live.listener?.({ organizationId: org, type: "notifications.changed" });
  expect(await within(inbox).findByRole("link", { name: "Task due today" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Notifications (1 unread)" })).toBeTruthy();
});

it("focuses the notification dialog and returns focus when Escape dismisses it", async () => {
  apiRequest.mockImplementation((path: string) => Promise.resolve(path.endsWith("/unread-count")
    ? { count: 0 } : { data: [], nextCursor: null }));
  render(<NotificationInbox organizationId={org} />);
  const trigger = await screen.findByRole("button", { name: "Notifications" });
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "Notifications" });
  const close = within(dialog).getByRole("button", { name: "Close notifications" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull());
  expect(document.activeElement).toBe(trigger);
});
