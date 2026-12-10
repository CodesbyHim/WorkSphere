import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationInbox } from "./notification-inbox";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));
vi.mock("./live-events", () => ({ useLiveHint: () => undefined }));
const org = "00000000-0000-4000-8000-000000000001", project = "00000000-0000-4000-8000-000000000002", task = "00000000-0000-4000-8000-000000000003";
const item = { id: "00000000-0000-4000-8000-000000000004", kind: "task.status_changed", createdAt: "2026-01-01T00:00:00Z", readAt: null, dismissedAt: null, projectId: project, taskId: task };

beforeEach(() => { apiRequest.mockReset(); });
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
  const inbox = await screen.findByRole("region", { name: "Notification inbox" });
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
  const inbox = await screen.findByRole("region", { name: "Notification inbox" });
  fireEvent.click(await within(inbox).findByRole("button", { name: "Dismiss" }));
  await within(inbox).findByText("Could not update the notification. Try again.");
  expect(within(inbox).getByRole("link", { name: "Task status changed" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Notifications (1 unread)" })).toBeTruthy();
});
