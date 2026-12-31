import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { apiRequest } from "@/lib/auth-client";
import { AssignedTasks } from "./role-dashboard";
import { WorkspaceQueryProvider } from "./workspace-query";

vi.mock("@/lib/auth-client", async original => ({ ...await original<typeof import("@/lib/auth-client")>(), apiRequest: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("recovers from a failed read, links to the task and resets pagination on filtering", async () => {
  const task = { id: "1", title: "Prepare review", projectId: "p", project: { title: "Launch" },
    status: "TODO", priority: "HIGH", dueOn: "2027-01-01T00:00:00Z" };
  const api = vi.mocked(apiRequest);
  api.mockRejectedValueOnce(new Error("Unavailable")).mockImplementation(async path => {
    if (path.includes("status=DONE") || path.includes("search=missing")) return { data: [], nextCursor: null };
    return path.includes("cursor=next")
      ? { data: [{ ...task, id: "2", title: "Later assignment" }], nextCursor: null }
      : { data: [task], nextCursor: "next" };
  });
  render(<WorkspaceQueryProvider userId="synthetic"><AssignedTasks organizationId="org" /></WorkspaceQueryProvider>);
  expect(screen.getByText("Loading assigned tasks…")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Retry tasks" }));
  expect((await screen.findByRole("link", { name: task.title })).getAttribute("href")).toBe("/api/workspace/organizations/org/projects/p/tasks/1");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByText("Later assignment");
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "DONE" } });
  await screen.findByText("No assigned tasks match these filters.");
  expect(api.mock.calls.at(-1)?.[0]).toBe("organizations/org/assigned-tasks?limit=20&status=DONE");
  fireEvent.change(screen.getByLabelText("Search by title"), { target: { value: "missing" } });
  await waitFor(() => expect(api.mock.calls.at(-1)?.[0]).toContain("search=missing"));
  expect(screen.queryByRole("link")).toBeNull();
});
