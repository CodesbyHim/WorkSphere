import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useQueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { MilestonePage } from "./project-milestones";
import { ProjectTasks } from "./project-task-collections";
import { useProjectWorkKey } from "./project-work-queries";
import { reconcileWorkspaceQueries, WorkspaceQueryProvider } from "./workspace-query";
import { TaskPage } from "./task-page";

vi.mock("@/lib/auth-client", () => ({
  apiRequest: vi.fn(), getSessionGeneration: () => 0,
  ApiError: class ApiError extends Error { constructor(public status: number) { super(String(status)); } },
}));
const request = vi.mocked(apiRequest);
const base = "organizations/org/projects/project";
const initial = { id: "first", title: "First task", status: "TODO", priority: "HIGH", dueOn: "2020-01-02",
  assigneeId: null, parentId: null, milestoneId: null, version: 1 };
const milestone = { id: "m1", title: "Launch", dueOn: "2027-01-02T00:00:00.000Z" };
const page = (data: unknown[] = [], nextCursor: string | null = null) => ({ data, nextCursor });
const mount = (node: React.ReactElement) => render(node, {
  wrapper: ({ children }) => <WorkspaceQueryProvider userId="synthetic">{children}</WorkspaceQueryProvider>,
});
const select = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => { request.mockReset(); });
afterEach(cleanup);

it("keeps loaded tasks on a failed next page, retries and deduplicates, and resets on combined filters", async () => {
  let pageAttempts = 0;
  request.mockImplementation(async path => {
    if (path.includes("/milestones?")) return page([milestone]);
    const params = new URLSearchParams(path.split("?")[1]);
    if (params.has("status")) return page();
    if (!params.has("cursor")) return page([initial], "next");
    if (++pageAttempts === 1) throw new ApiError(500, "INTERNAL_ERROR");
    return page([initial, { ...initial, id: "second", title: "Second task" }]);
  });
  mount(<ProjectTasks base={base} role="member" membershipId="reader" />);
  fireEvent.click(await screen.findByRole("button", { name: "Load more tasks" }));
  await screen.findByText("Could not load tasks.");
  expect(screen.getByRole("link", { name: "First task" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry tasks" }));
  await screen.findByRole("link", { name: "Second task" });
  expect(screen.getAllByRole("link", { name: "First task" })).toHaveLength(1);
  expect(screen.getByText("All tasks loaded.")).toBeTruthy();
  select("Filter tasks by status", "TODO");
  select("Filter tasks by priority", "HIGH");
  select("Filter tasks by overdue status", "true");
  select("Filter tasks by milestone", milestone.id);
  select("Filter tasks by parent", "none");
  select("Filter tasks by assignee", "reader");
  await screen.findByText("No tasks match the current filters.");
  expect(screen.queryByText("Second task")).toBeNull();
  const latest = request.mock.calls.filter(([path]) => path.startsWith(`${base}/tasks?`)).at(-1)?.[0];
  expect(Object.fromEntries(new URLSearchParams(latest?.split("?")[1]))).toEqual({
    limit: "20", status: "TODO", priority: "HIGH", overdue: "true", milestoneId: "m1", parentId: "none", assigneeId: "reader",
  });
  expect(request.mock.calls.some(([path]) => path.includes("/assignees?"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByRole("link", { name: "First task" });
  expect(screen.queryByText("Second task")).toBeNull();
});

it("opens members on their assigned tasks using the existing project filter", async () => {
  request.mockImplementation(async path => path.includes("/milestones?") ? page() : page([initial]));
  mount(<ProjectTasks base={base} role="member" membershipId="reader" />);
  expect(await screen.findByRole("link", { name: "First task" })).toBeTruthy();
  expect((screen.getByLabelText("Filter tasks by assignee") as HTMLSelectElement).value).toBe("reader");
  expect(request.mock.calls.some(([path]) => path.startsWith(`${base}/tasks?`) && path.includes("assigneeId=reader"))).toBe(true);
  expect(screen.queryByRole("link", { name: "New task" })).toBeNull();
});

it("aborts an obsolete page on project switch and clears rows when access is denied on a later page", async () => {
  let oldSignal: AbortSignal | undefined;
  let complete: (result: unknown) => void = () => undefined;
  request.mockImplementation(async (path, _method, _payload, options) => {
    if (path.includes("/milestones?")) return page();
    if (path.includes("cursor=") && path.startsWith(base)) {
      oldSignal = options?.signal as AbortSignal;
      return new Promise(resolve => { complete = resolve; });
    }
    if (path.includes("cursor=")) throw new ApiError(404, "NOT_FOUND");
    return page([path.startsWith(base) ? initial : { ...initial, title: "Other project task" }], "next");
  });
  const view = mount(<ProjectTasks key={base} base={base} role="auditor" />);
  fireEvent.click(await screen.findByRole("button", { name: "Load more tasks" }));
  await waitFor(() => expect(oldSignal).toBeDefined());
  view.rerender(<ProjectTasks key="other" base="organizations/another/projects/other" role="auditor" />);
  await waitFor(() => expect(oldSignal?.aborted).toBe(true));
  await act(async () => complete(page([{ ...initial, title: "Stale task" }])));
  expect(screen.queryByText("Stale task")).toBeNull();
  await screen.findByText("Other project task");
  fireEvent.click(screen.getByRole("button", { name: "Load more tasks" }));
  await screen.findByText("These tasks are no longer available to you.");
  expect(screen.queryByText("Other project task")).toBeNull();
});

it("reconciles work after an in-flight next page completes", async () => {
  let complete: (result: unknown) => void = () => undefined;
  let signal: AbortSignal | undefined;
  let reconciled: Promise<void> | undefined;
  const later = { ...initial, id: "second", title: "Later task" };
  request.mockImplementation(async (path, _method, _payload, options) => {
    if (path.includes("/milestones?")) return page();
    if (!path.includes("cursor=")) return page([initial], "next");
    if (signal) return page([later]);
    signal = options?.signal as AbortSignal;
    return new Promise(resolve => { complete = resolve; });
  });
  function Fixture() {
    const client = useQueryClient();
    const key = useProjectWorkKey(base);
    return <>
      <button onClick={() => { reconciled = reconcileWorkspaceQueries(client, [...key, "tasks"]); }}>Reconcile work</button>
      <ProjectTasks base={base} role="auditor" />
    </>;
  }
  mount(<Fixture />);
  fireEvent.click(await screen.findByRole("button", { name: "Load more tasks" }));
  await waitFor(() => expect(signal).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Reconcile work" }));
  await act(async () => {
    expect(signal?.aborted).toBe(false);
    complete(page([later]));
    await reconciled;
  });
  await screen.findByRole("link", { name: "Later task" });
  expect(screen.getByRole("link", { name: "First task" })).toBeTruthy();
  expect(request.mock.calls.filter(([path]) => path.startsWith(`${base}/tasks?`))).toHaveLength(4);
});

it("validates a milestone edit, preserves the draft on a failed save and submits only changed fields", async () => {
  let saves = 0;
  let current = milestone;
  request.mockImplementation(async (path, method, body) => {
    if (path.includes("/tasks?")) return page();
    if (method === "PATCH") {
      if (++saves === 1) throw new ApiError(500, "INTERNAL_ERROR");
      current = { ...current, ...(body as Partial<typeof milestone>) };
    }
    return { milestone: current };
  });
  mount(<MilestonePage base={base} milestoneId="m1" role="manager" />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit milestone" }));
  const title = screen.getByLabelText("Milestone title");
  fireEvent.change(title, { target: { value: " " } });
  fireEvent.click(screen.getByRole("button", { name: "Save milestone" }));
  await screen.findByText("Enter a milestone title.");
  expect(title.getAttribute("aria-invalid")).toBe("true");
  expect(saves).toBe(0);
  fireEvent.change(title, { target: { value: "Revised launch" } });
  fireEvent.click(screen.getByRole("button", { name: "Save milestone" }));
  await screen.findByText(/Your draft is still available/);
  expect(screen.getByDisplayValue("Revised launch")).toBe(title);
  fireEvent.click(screen.getByRole("button", { name: "Save milestone" }));
  await screen.findByText("Milestone saved.");
  expect(screen.getByRole("heading", { name: "Revised launch" })).toBeTruthy();
  expect(request.mock.calls.filter(([, method]) => method === "PATCH").map(([, , body]) => body))
    .toEqual([{ title: "Revised launch" }, { title: "Revised launch" }]);
});

it("links a parent to its children and a child back to the named parent", async () => {
  const child = { ...initial, id: "child", parentId: initial.id, title: "Child task", assigneeId: "member",
    assignee: { member: { user: { displayName: "Child assignee" } } } };
  request.mockImplementation(async path => {
    if (path.includes("/activity?")) return page();
    if (path.includes("/comments?")) return page();
    if (path.includes("parentId=first")) return page([child]);
    return { task: path.endsWith("/child") ? child : initial };
  });
  const props = { organizationId: "org", projectId: "project", membership: { id: "manager", role: "manager" } as const };
  const view = mount(<TaskPage {...props} taskId={initial.id} />);
  const subtasks = await screen.findByRole("region", { name: "Subtasks" });
  expect((await within(subtasks).findByRole("link", { name: "Child task" })).getAttribute("href")).toBe(`/api/workspace/${base}/tasks/child`);
  expect(within(subtasks).getByText(/Child assignee/)).toBeTruthy();
  expect(within(subtasks).getByRole("link", { name: "New subtask" })).toBeTruthy();
  view.rerender(<TaskPage {...props} taskId="child" />);
  expect((await screen.findByRole("link", { name: "First task" })).getAttribute("href")).toBe(`/api/workspace/${base}/tasks/first`);
  expect(screen.queryByRole("link", { name: "New subtask" })).toBeNull();
  expect(screen.getByRole("button", { name: "Edit task" })).toBeTruthy();
});
