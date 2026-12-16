import { act, cleanup, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceQueryProvider } from "./workspace-query";
import { TaskPage } from "./task-page";
import { WorkspaceShell } from "./workspace-shell";
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useRouter: () => ({ push: vi.fn() }) }));
import type { Task } from "./workspace-ui";

const render = (element: React.ReactElement) => rtlRender(element, {
  wrapper: ({ children }) => <WorkspaceQueryProvider userId="editor">{children}</WorkspaceQueryProvider>,
});
const fetchApi = vi.fn<typeof fetch>();
const original: Task = {
  id: "task-1", title: "Original title", description: "Original notes", status: "TODO",
  priority: "MEDIUM", version: 1, dueOn: "2027-01-15T00:00:00.000Z",
  assigneeId: "member-1", milestoneId: "milestone-1", parentId: null, createdAt: "", updatedAt: "",
};
const owner = { id: "owner-1", role: "owner" } as const;
const route = { organizationId: "org-1", projectId: "project-1", taskId: original.id };
const taskUrl = "/api/v1/organizations/org-1/projects/project-1/tasks/task-1";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const reply = (status: number, code: string) => json({ error: { code, requestId: "test-request" } }, status);
const taskResponse = (task = original) => json({ task });
const patches = () => fetchApi.mock.calls.filter(([, request]) => request?.method === "PATCH");
const sent = () => patches().map(([, request]) => JSON.parse(String(request?.body)));
type Server = (url: string, request?: RequestInit) => Response | Promise<Response>;

function simulate(server: Server) {
  fetchApi.mockImplementation(async (path, request) => {
    const url = String(path);
    if (url.includes("/activity?")) return json({ data: [], nextCursor: null });
    if (url.includes("/comments?")) return json({ data: [], nextCursor: null });
    if (url.includes("/attachments?")) return json({ data: [], nextCursor: null });
    if (url.includes("/tasks?")) return json({ data: [], nextCursor: null });
    if (url.endsWith("/milestones/milestone-1")) return json({ milestone: { id: "milestone-1", title: "Launch" } });
    if (url.includes("/milestones?")) return json({ data: [
      { id: "milestone-1", title: "Launch" }, { id: "milestone-2", title: "Follow-up" },
    ], nextCursor: null });
    if (url.includes("/assignees?")) return json({ data: [
      { memberId: "member-1", role: "member", displayName: "Assignee one" },
      { memberId: "member-2", role: "manager", displayName: "Assignee two" },
    ], nextCursor: null });
    return server(url, request);
  });
}

function savedVersion(version: number) {
  return { ...original, title: `Saved title v${version}`, priority: "HIGH", version };
}

function edit(scope: HTMLElement = document.body) {
  fireEvent.click(within(scope).getByRole("button", { name: "Edit task" }));
}

function change(label: string, value: string, scope: HTMLElement = document.body) {
  fireEvent.change(within(scope).getByLabelText(label, { exact: true }), { target: { value } });
}

function click(name: string, scope: HTMLElement = document.body) {
  fireEvent.click(within(scope).getByRole("button", { name }));
}

async function start() {
  render(<TaskPage {...route} membership={owner} />);
  await screen.findByRole("button", { name: "Edit task" });
  edit();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("keeps drafts through activity retry and refreshes history only from accepted server data", async () => {
  simulate((_url, request) => request?.method === "PATCH" ? taskResponse({ ...original, title: "Accepted edit", version: 2 }) : taskResponse());
  const server = fetchApi.getMockImplementation()!;
  let reads = 0;
  fetchApi.mockImplementation((input, request) => {
    if (!String(input).includes("/activity?")) return server(input, request);
    reads++;
    return Promise.resolve(reads === 1 ? reply(500, "INTERNAL_ERROR") : json({ data: [], nextCursor: null }));
  });
  await start();
  change("Title", "Accepted edit");
  await screen.findByRole("button", { name: "Retry activity" });
  click("Retry activity");
  await screen.findByText("No activity yet.");
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Accepted edit");
  expect(sent()).toEqual([]);
  click("Save changes");
  await screen.findByText("Task saved.");
  await screen.findByText("No activity yet.");
  expect(reads).toBe(3);
  expect(screen.queryByText("task.updated")).toBeNull();
});

beforeEach(() => {
  fetchApi.mockReset();
  vi.stubGlobal("fetch", fetchApi);
  document.cookie = "ws_csrf=synthetic-proof; path=/";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.cookie = "ws_csrf=; max-age=0; path=/";
});

it("initializes every field and uses the authorized response and version after saving", async () => {
  simulate((url, request) => {
    expect(url).toBe(taskUrl);
    if (request?.method !== "PATCH") return taskResponse();
    expect(request.headers).toMatchObject({ "X-CSRF-Token": "synthetic-proof" });
    expect(request.credentials).toBe("include");
    return taskResponse({ ...original, title: "Edited title", description: "", status: "DONE",
      priority: "URGENT", dueOn: null, assigneeId: "member-2", milestoneId: null, version: 2 });
  });
  await start();
  await screen.findByRole("option", { name: "Assignee two" });
  expect(screen.queryByRole("option", { name: "Auditor" })).toBeNull();
  expect(screen.queryByRole("option", { name: "Revoked" })).toBeNull();
  const values = { Title: "Original title", Description: "Original notes", Status: "TODO",
    Priority: "MEDIUM", "Due date": "2027-01-15", Assignee: "member-1", Milestone: "milestone-1" };
  for (const [label, value] of Object.entries(values)) {
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
  }
  for (const [label, value] of Object.entries({
    Title: " Edited title ", Description: "", Status: "DONE", Priority: "URGENT", "Due date": "",
    Assignee: "member-2", Milestone: "",
  })) change(label, value);
  click("Save changes");
  expect(await screen.findByText("Task saved.")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Edited title" })).toBeTruthy();
  expect(sent()).toEqual([{ expectedVersion: 1, title: "Edited title", description: "", status: "DONE",
    priority: "URGENT", dueOn: null, assigneeId: "member-2", milestoneId: null }]);
  edit();
  expect(screen.getByText("Based on version 2")).toBeTruthy();
});

it("retains the whole draft after backend validation rejects a change", async () => {
  simulate((_url, request) => request?.method === "PATCH" ? reply(400, "INVALID_BODY") : taskResponse());
  await start();
  change("Title", "My title");
  change("Description", "My notes");
  click("Save changes");
  expect(await screen.findByText(/task changes were rejected/)).toBeTruthy();
  expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My notes");
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("My title");
  expect(sent()).toHaveLength(1);
});

it("rejects a whitespace-only title before sending a PATCH", async () => {
  simulate(() => taskResponse());
  await start();
  change("Title", "   ");
  click("Save changes");
  expect(screen.getByText("Enter a task title.")).toBeTruthy();
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("   ");
  expect(patches()).toHaveLength(0);
});

it("simulates two editors, compares three values and saves reconciled changes only after explicit resubmission", async () => {
  let stored = original;
  const statuses: number[] = [];
  simulate((_url, request) => {
    if (request?.method !== "PATCH") return taskResponse(stored);
    const { expectedVersion, ...changes } = JSON.parse(String(request.body));
    if (expectedVersion !== stored.version) {
      statuses.push(409);
      return reply(409, "CONFLICT");
    }
    statuses.push(200);
    stored = { ...stored, ...changes, version: stored.version + 1 };
    return taskResponse(stored);
  });
  render(<>
    <section aria-label="First editor"><TaskPage {...route} membership={owner} /></section>
    <section aria-label="Second editor"><TaskPage {...route} membership={{ ...owner, id: "owner-2" }} /></section>
  </>);
  await screen.findAllByRole("button", { name: "Edit task" });
  const first = screen.getByRole("region", { name: "First editor" });
  const second = screen.getByRole("region", { name: "Second editor" });
  edit(first);
  edit(second);
  change("Title", "First editor title", first);
  change("Priority", "HIGH", first);
  change("Title", "Second editor title", second);
  change("Description", "Second editor notes", second);
  click("Save changes", first);
  await within(first).findByText("Task saved.");
  click("Save changes", second);
  const comparison = await within(second).findByRole("region", { name: "Review a newer task version" });
  await within(comparison).findByText("Compare original version 1 with latest saved version 2.");
  for (const value of ["Original title", "Second editor title", "First editor title",
    "Changed by both editors", "Changed in your draft", "Changed in the latest saved task"]) {
    expect(within(comparison).getAllByText(value).length).toBeGreaterThan(0);
  }
  expect(within(comparison).getByText("Review local draft")).toBeTruthy();
  expect((within(comparison).getByRole("button", { name: "Apply choices to draft" }) as HTMLButtonElement).disabled).toBe(true);
  expect(statuses).toEqual([200, 409]);
  change("Value for Title", "latest", second);
  click("Apply choices to draft", second);
  expect((within(second).getByLabelText("Title") as HTMLInputElement).value).toBe("First editor title");
  expect((within(second).getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Second editor notes");
  expect((within(second).getByLabelText("Priority") as HTMLSelectElement).value).toBe("HIGH");
  expect(sent()).toHaveLength(2);
  click("Save changes", second);
  await within(second).findByText("Task saved.");
  expect(statuses).toEqual([200, 409, 200]);
  expect(sent()).toEqual([
    { expectedVersion: 1, title: "First editor title", priority: "HIGH" },
    { expectedVersion: 1, title: "Second editor title", description: "Second editor notes" },
    { expectedVersion: 2, description: "Second editor notes" },
  ]);
  expect(stored).toMatchObject({ version: 3, title: "First editor title", description: "Second editor notes", priority: "HIGH" });
});

it("retains a reconciled draft when another writer advances the reviewed version", async () => {
  let version = 1;
  simulate((_url, request) => {
    if (request?.method === "PATCH") { version++; return reply(409, "CONFLICT"); }
    return taskResponse(version === 1 ? original : savedVersion(version));
  });
  await start();
  change("Title", "Keep this title");
  change("Description", "Keep these notes");
  click("Save changes");
  await screen.findByText("Compare original version 1 with latest saved version 2.");
  change("Value for Title", "local");
  click("Apply choices to draft");
  click("Save changes");
  await screen.findByText("Compare original version 2 with latest saved version 3.");
  expect(screen.getAllByText("Keep this title").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Keep these notes").length).toBeGreaterThan(0);
  expect(sent()).toEqual([
    { expectedVersion: 1, title: "Keep this title", description: "Keep these notes" },
    { expectedVersion: 2, title: "Keep this title", description: "Keep these notes" },
  ]);
});

it("requires confirmation before accepting the latest and discarding the draft", async () => {
  let changed = false;
  simulate((_url, request) => {
    if (request?.method === "PATCH") { changed = true; return reply(409, "CONFLICT"); }
    return taskResponse(changed ? savedVersion(2) : original);
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await start();
  change("Title", "Unsaved");
  click("Save changes");
  await screen.findByText(/latest saved version 2/);
  click("Accept latest and discard draft");
  expect(screen.getAllByText("Unsaved").length).toBeGreaterThan(0);
  click("Accept latest and discard draft");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Unsaved")).toBeNull();
  expect(screen.getByRole("heading", { name: "Saved title v2" })).toBeTruthy();
  expect(patches()).toHaveLength(1);
});

it("keeps a conflicted draft reviewable and retries only the latest GET after a read failure", async () => {
  let reads = 0;
  simulate((_url, request) => {
    if (request?.method === "PATCH") return reply(409, "CONFLICT");
    reads++;
    if (reads === 2) return reply(503, "UNAVAILABLE");
    return taskResponse(reads === 1 ? original : savedVersion(2));
  });
  await start();
  change("Description", "Still here");
  click("Save changes");
  await screen.findByText("Could not load the latest task. Your draft is still available.");
  expect(screen.getByText("Still here")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  click("Retry loading latest task");
  expect(await screen.findByText("Compare original version 1 with latest saved version 2.")).toBeTruthy();
  expect(reads).toBe(3);
  expect(patches()).toHaveLength(1);
});

it("keeps unrelated 409 errors in the edit form without fetching or replaying", async () => {
  simulate((_url, request) => request?.method === "PATCH" ? reply(409, "OTHER_CONFLICT") : taskResponse());
  await start();
  change("Title", "Unsaved title");
  click("Save changes");
  await screen.findByText("The server rejected this change. Your draft is still available.");
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Unsaved title");
  expect(screen.queryByText("Review a newer task version")).toBeNull();
  expect(fetchApi.mock.calls.filter(([url]) => url === taskUrl)).toHaveLength(2);
});

it("retains the original version and draft after an ambiguous network error", async () => {
  let stored = original;
  simulate((_url, request) => {
    if (request?.method !== "PATCH") return taskResponse(stored);
    const { expectedVersion, title } = JSON.parse(String(request.body));
    if (expectedVersion !== stored.version) return reply(409, "CONFLICT");
    stored = { ...stored, title, version: stored.version + 1 };
    throw new Error("Connection dropped after the commit");
  });
  await start();
  change("Title", "My unsaved title");
  click("Save changes");
  await screen.findByText(/Could not confirm the save/);
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("My unsaved title");
  expect(sent()).toEqual([{ expectedVersion: 1, title: "My unsaved title" }]);
  click("Save changes");
  await screen.findByText("Compare original version 1 with latest saved version 2.");
  expect(sent()).toEqual(Array(2).fill({ expectedVersion: 1, title: "My unsaved title" }));
  expect(stored.version).toBe(2);
});

it("refreshes authentication without replaying a rejected mutation", async () => {
  simulate((url, request) => {
    if (url.endsWith("/auth/refresh")) return new Response(null, { status: 204 });
    if (url.endsWith("/auth/me")) return reply(401, "UNAUTHENTICATED");
    return request?.method === "PATCH" ? reply(401, "UNAUTHENTICATED") : taskResponse();
  });
  await start();
  change("Title", "Preserved after refresh");
  click("Save changes");
  await screen.findByText(/Check your session and submit again/);
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Preserved after refresh");
  expect(fetchApi.mock.calls.filter(([url]) => String(url).endsWith("/auth/refresh"))).toHaveLength(1);
  expect(patches()).toHaveLength(1);
});

it("blocks duplicate submissions while the first save is pending", async () => {
  const save = deferred<Response>();
  simulate((_url, request) => request?.method === "PATCH" ? save.promise : taskResponse());
  await start();
  change("Title", "Changed once");
  const form = screen.getByRole("form", { name: "Edit task" });
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(patches()).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
  await act(async () => { save.resolve(taskResponse({ ...original, title: "Changed once", version: 2 })); });
  expect(screen.getByText("Task saved.")).toBeTruthy();
});

it.each([null, { id: "audit", role: "auditor" }, { id: "other", role: "member" }] as const)(
  "keeps read-only access free of editing controls for %j", async (membership) => {
    simulate(() => taskResponse());
    render(<TaskPage {...route} membership={membership} />);
    await screen.findByRole("heading", { name: "Original title" });
    expect(screen.queryByRole("button", { name: "Edit task" })).toBeNull();
  },
);

it("sends only a versioned status change for an assigned member", async () => {
  simulate((_url, request) => taskResponse(request?.method === "PATCH"
    ? { ...original, version: 2, status: "BLOCKED" } : original));
  render(<TaskPage {...route} membership={{ id: "member-1", role: "member" }} />);
  await screen.findByRole("button", { name: "Edit task" });
  edit();
  expect(screen.queryByLabelText("Title")).toBeNull();
  expect(screen.queryByLabelText("Assignee")).toBeNull();
  change("Status", "BLOCKED");
  click("Save changes");
  await screen.findByText("Task saved.");
  expect(sent()).toEqual([{ expectedVersion: 1, status: "BLOCKED" }]);
});

it("lets a manager unassign a task without querying the owner-only grant directory", async () => {
  simulate((_url, request) => taskResponse(request?.method === "PATCH"
    ? { ...original, version: 2, assigneeId: null } : original));
  render(<TaskPage {...route} membership={{ id: "manager", role: "manager" }} />);
  await screen.findByRole("button", { name: "Edit task" });
  edit();
  const assignee = screen.getByLabelText("Assignee") as HTMLSelectElement;
  expect(assignee.value).toBe("member-1");
  fireEvent.change(assignee, { target: { value: "" } });
  click("Save changes");
  await screen.findByText("Task saved.");
  expect(fetchApi.mock.calls.some(([url]) => String(url).includes("/grants?"))).toBe(false);
  expect(sent()).toEqual([{ expectedVersion: 1, assigneeId: null }]);
});

it("hides task and draft on denied conflict refresh", async () => {
  let changed = false;
  simulate((_url, request) => {
    if (request?.method === "PATCH") { changed = true; return reply(409, "CONFLICT"); }
    return changed ? reply(404, "NOT_FOUND") : taskResponse();
  });
  await start();
  change("Title", "Private unsaved title");
  click("Save changes");
  await screen.findByText("This task is no longer available to you.");
  expect(screen.queryByText("Original title")).toBeNull();
  expect(screen.queryByDisplayValue("Private unsaved title")).toBeNull();
  expect(screen.queryByText("Review local draft")).toBeNull();
});

it("verifies read access after a missing milestone without losing the draft", async () => {
  simulate((_url, request) => request?.method === "PATCH" ? reply(404, "NOT_FOUND") : taskResponse());
  await start();
  change("Title", "Keep editing this");
  await screen.findByRole("option", { name: "Follow-up" });
  change("Milestone", "milestone-2");
  click("Save changes");
  await screen.findByText(/selected milestone is unavailable/);
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Keep editing this");
  expect((screen.getByLabelText("Milestone") as HTMLSelectElement).value).toBe("milestone-2");
});

it("hides previously authorized data while rechecking a denied save and renders only the newly authorized read", async () => {
  const read = deferred<Response>();
  let denied = false;
  simulate((_url, request) => {
    if (request?.method === "PATCH") { denied = true; return reply(403, "FORBIDDEN"); }
    return denied ? read.promise : taskResponse();
  });
  await start();
  change("Title", "Losing draft");
  click("Save changes");
  await screen.findByText("Checking task access…");
  expect(screen.queryByText("Original title")).toBeNull();
  expect(screen.queryByDisplayValue("Losing draft")).toBeNull();
  await act(async () => { read.resolve(taskResponse(savedVersion(2))); });
  expect(screen.getByText("Saved title v2")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit task" })).toBeNull();
});

it("isolates initial reads and in-flight saves across a task and tenant change", async () => {
  const oldTask = deferred<Response>();
  const oldSave = deferred<Response>();
  simulate((url, request) => {
    if (request?.method === "PATCH") return oldSave.promise;
    if (url.endsWith("/waiting-task")) return oldTask.promise;
    if (url.includes("/org-2/")) return taskResponse({ ...original, id: "task-2", title: "Tenant two task" });
    return taskResponse();
  });
  const view = render(<TaskPage {...route} taskId="waiting-task" membership={owner} />);
  view.rerender(<TaskPage {...route} membership={owner} />);
  await screen.findByRole("button", { name: "Edit task" });
  edit();
  change("Title", "Old unsaved title");
  click("Save changes");
  view.rerender(<TaskPage {...route} organizationId="org-2" taskId="task-2" membership={owner} />);
  expect(screen.queryByText("Original title")).toBeNull();
  expect(await screen.findByText("Tenant two task")).toBeTruthy();
  edit();
  change("Title", "Active draft");
  await act(async () => {
    oldTask.resolve(taskResponse({ ...original, title: "Old read" }));
    oldSave.resolve(taskResponse({ ...original, title: "Old save", version: 2 }));
  });
  expect(screen.queryByText("Old read")).toBeNull();
  expect(screen.queryByText("Old save")).toBeNull();
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Active draft");
});

it("warns before navigation or cancel and drops the draft on a confirmed tenant change", async () => {
  simulate(() => taskResponse());
  vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
  await start();
  change("Description", "Private notes");
  click("Cancel editing");
  expect(screen.getByDisplayValue("Private notes")).toBeTruthy();
  const navigation = new Event("beforeunload", { cancelable: true });
  expect(window.dispatchEvent(navigation)).toBe(false);
  const switchEvent = () => new Event("worksphere-organization-changing", { cancelable: true });
  expect(window.dispatchEvent(switchEvent())).toBe(false);
  expect(screen.getByDisplayValue("Private notes")).toBeTruthy();
  act(() => { expect(window.dispatchEvent(switchEvent())).toBe(true); });
  expect(screen.queryByDisplayValue("Private notes")).toBeNull();
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
});

it("remounts the editor when the authenticated user changes and clears it on session end", async () => {
  const user = { id: "user-1", normalizedEmail: "one@example.test", displayName: "User one", platformAdmin: false };
  let activeUser = user;
  simulate((url) => url.endsWith("/auth/me") ? json({ user: activeUser })
    : url.includes("organizations?") || url.includes("projects?") ? json({ data: [], nextCursor: null }) : taskResponse());
  const child = <TaskPage {...route} membership={owner} />;
  const view = render(<WorkspaceShell user={user}>{child}</WorkspaceShell>);
  await screen.findByRole("button", { name: "Edit task" });
  edit();
  change("Description", "Previous user draft");
  activeUser = { ...user, id: "user-2" };
  view.rerender(<WorkspaceShell user={activeUser}>{child}</WorkspaceShell>);
  expect(screen.queryByDisplayValue("Previous user draft")).toBeNull();
  await screen.findByRole("button", { name: "Edit task" });
  edit();
  change("Description", "Current user draft");
  // Only the TaskPage capture listener is needed here. Skip the shell's document navigation in jsdom.
  window.addEventListener("worksphere-session-ended", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
  act(() => { window.dispatchEvent(new Event("worksphere-session-ended")); });
  expect(screen.queryByDisplayValue("Current user draft")).toBeNull();
  expect(screen.queryByText("Original title")).toBeNull();
});

it("keeps a historical name, pages through assignees and preserves edits after stale selection", async () => {
  simulate((_url, request) => request?.method === "PATCH" ? reply(400, "INVALID_BODY")
    : taskResponse({ ...original, assignee: { member: { user: { displayName: "Past member" } } } }));
  const server = fetchApi.getMockImplementation()!;
  let failed = false;
  fetchApi.mockImplementation(async (input, request) => {
    const path = String(input);
    if (!path.includes("/assignees?")) return server(input, request);
    if (!failed) { failed = true; return reply(500, "INTERNAL_ERROR"); }
    if (path.includes("search=Absent")) return json({ data: [], nextCursor: null });
    const later = path.includes("cursor=next");
    return json({ data: [{ memberId: later ? "later" : "first", displayName: later ? "Later member" : "First member" }],
      nextCursor: later ? null : "next" });
  });
  render(<TaskPage {...route} membership={{ id: "manager", role: "manager" }} />);
  await screen.findByText("Past member");
  edit();
  await screen.findByRole("button", { name: "Retry assignees" });
  click("Retry assignees");
  await screen.findByText("First member");
  expect((screen.getByRole("option", { name: /Past member/ }) as HTMLOptionElement).disabled).toBe(true);
  click("Next assignees");
  await screen.findByText("Later member");
  change("Assignee", "later");
  change("Description", "Keep these notes");
  click("Save changes");
  await screen.findByText(/task changes were rejected/);
  change("Find assignees", "Absent");
  click("Search assignees");
  await screen.findByText("No matching assignees.");
  change("Assignee", "");
  expect(screen.getByDisplayValue("Keep these notes")).toBeTruthy();
  expect(sent()).toEqual([{ expectedVersion: 1, assigneeId: "later", description: "Keep these notes" }]);
});
