import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import WorkspacePage from "./page";
import { WorkspaceShell } from "./workspace-shell";
import { workspaceKeys } from "./workspace-query";
import { LiveEvents } from "./live-events";

const { apiRequest, logout, verifyWorkspace, getSessionGeneration } = vi.hoisted(() => ({
  apiRequest: vi.fn(), logout: vi.fn(), verifyWorkspace: vi.fn(), getSessionGeneration: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  apiRequest: (path: string, ...args: unknown[]) => path.endsWith("/dashboard") ? Promise.resolve({ asOfDate: "2026-12-30", projectCount: 0, open: 0, completed: 0, overdue: 0, inProgress: 0, pastDue: [], upcoming: [], projects: [] }) : apiRequest(path, ...args),
  getSessionGeneration,
  auth: { logout, verifyWorkspace, checkWorkspace: vi.fn() },
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } },
}));
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useRouter: () => ({ push: vi.fn() }) }));

const user = { id: "user-1", normalizedEmail: "owner@example.test", displayName: "Owner", platformAdmin: false };
const session = { userId: user.id, generation: 0 };
const acme = { id: "org-1", name: "Acme", slug: "acme", createdAt: "2026-01-01", membership: { id: "m-1", role: "owner" } };
const beta = { ...acme, id: "org-2", name: "Beta", membership: { id: "m-2", role: "member" } };
const page = (data: unknown[] = [], nextCursor: string | null = null) => ({ data, nextCursor });

beforeEach(() => {
  apiRequest.mockReset();
  logout.mockReset();
  verifyWorkspace.mockReset().mockResolvedValue(undefined);
  getSessionGeneration.mockReset().mockReturnValue(0);
  window.localStorage.clear();
});
afterEach(() => cleanup());

it("keeps a rejected event stream in cooldown across focus changes", async () => {
  vi.useFakeTimers();
  const connections: RejectedStream[] = [];
  class RejectedStream {
    static CLOSED = 2;
    readyState = RejectedStream.CLOSED;
    onerror?: () => void;
    addEventListener() {}
    close() {}
    constructor() { connections.push(this); }
  }
  vi.stubGlobal("EventSource", RejectedStream);
  apiRequest.mockResolvedValue({});
  try {
    const view = render(<LiveEvents organizationId={acme.id} membershipId={acme.membership.id} onAccess={vi.fn()}>Workspace</LiveEvents>);
    expect(connections).toHaveLength(1);
    connections[0].onerror?.();
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(2);
    view.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(2);
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it("shows owner navigation and project data returned for the active organization", async () => {
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?")
    ? page([acme]) : page([{ id: "project-1", organizationId: "org-1", projectKey: "OPS", title: "Operations", createdAt: "2026-01-01" }]));
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  expect(await screen.findByText("Organization administration")).toBeTruthy();
  expect(screen.getByRole("link", { name: "New project" })).toBeTruthy();
  expect(await screen.findByText("Organization management")).toBeTruthy();
  expect(screen.getByText("Projects")).toBeTruthy();
  await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("organizations/org-1/projects?limit=20", "GET", undefined,
    { signal: expect.any(AbortSignal) }));
  expect(screen.getByLabelText("Current organization")).toBeTruthy();
});

it("keeps the mobile navigation collapsed until requested and exposes its expanded state", async () => {
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([acme]) : page());
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  await screen.findByText("Organization administration");
  const toggle = await screen.findByRole("button", { name: "Open main navigation" });
  const navigation = screen.getByRole("navigation", { name: "Main navigation", hidden: true });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(navigation.getAttribute("data-open")).toBe("false");
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Close main navigation" }).getAttribute("aria-expanded")).toBe("true");
  expect(navigation.getAttribute("data-open")).toBe("true");
});

it.each([
  ["manager", "Project manager workspace", "Authorized projects"],
  ["member", "My work", "Your projects"],
  ["auditor", "Auditor workspace", "Read-only projects"],
] as const)("shows the %s role workspace and its permitted entry points", async (role, heading, directory) => {
  const organization = { ...acme, membership: { ...acme.membership, role } };
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([organization]) : page());
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  expect(await screen.findByText(heading)).toBeTruthy();
  expect(screen.getByRole("region", { name: directory })).toBeTruthy();
  expect(screen.getByRole("navigation", { name: `${role} workspace actions` })).toBeTruthy();
  if (role === "auditor") {
    expect(screen.queryByRole("link", { name: "Organization audit history" })).toBeNull();
    expect(screen.getAllByText(/read-only/i).length).toBeGreaterThan(0);
  }
  expect(screen.queryByRole("link", { name: "Organization settings" })).toBeNull();
});

it("waits for the initial scope before making a direct tenant form interactive", async () => {
  let finish!: (result: ReturnType<typeof page>) => void;
  const pending = new Promise<ReturnType<typeof page>>(resolve => { finish = resolve; });
  apiRequest.mockImplementation((path: string) => path.startsWith("organizations?") ? pending : page());
  window.history.replaceState(null, "", "/api/workspace/organizations/org-1/projects/new");
  try {
    render(<WorkspaceShell user={user}><label>Project title <input /></label></WorkspaceShell>);
    await screen.findByText("Loading your workspace…");
    expect(screen.queryByRole("textbox", { name: "Project title" })).toBeNull();
    await act(async () => finish(page([acme])));
    expect(await screen.findByRole("textbox", { name: "Project title" })).toBeTruthy();
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("keeps platform administrators without memberships in platform context", async () => {
  apiRequest.mockResolvedValue(page());
  render(<WorkspaceShell user={{ ...user, platformAdmin: true }}><p>Dashboard</p></WorkspaceShell>);
  expect(await screen.findByText("No organizations")).toBeTruthy();
  expect(screen.getByText("Platform administrator")).toBeTruthy();
  expect(screen.queryByText("Organization management")).toBeNull();
});

it("does not add audit navigation for managers or members", async () => {
  const manager = { ...acme, membership: { ...acme.membership, role: "manager" as const } };
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([manager]) : page());
  render(<WorkspaceShell user={user}><p>Dashboard</p></WorkspaceShell>);
  await screen.findByText("Authorized projects");
  expect(screen.queryByRole("link", { name: "Audit history" })).toBeNull();
});

it("accepts only an authorized organization preference when switching context", async () => {
  window.localStorage.setItem("worksphere.organization", "unavailable");
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([acme, beta]) : page());
  render(<WorkspaceShell user={user}><p>Dashboard</p></WorkspaceShell>);
  await waitFor(() => expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe("org-1"));
  fireEvent.change(screen.getByLabelText("Current organization"), { target: { value: "org-2" } });
  expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe("org-2");
  expect(window.localStorage.getItem("worksphere.organization")).toBe("org-2");
});

it("does not show another organization's owner navigation on an unauthorized route", async () => {
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([acme]) : page());
  window.history.replaceState(null, "", "/api/workspace/organizations/org-unavailable");
  try {
    render(<WorkspaceShell user={user}><p>Private organization detail</p></WorkspaceShell>);
    expect(await screen.findByText("This organization is no longer available.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Project administration" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Audit history" })).toBeNull();
    expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe("");
    expect(screen.queryByText("Private organization detail")).toBeNull();
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("loads later organization pages and applies an authorized preference from the final page", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ ...acme, id: `org-${index + 3}` }));
  window.localStorage.setItem("worksphere.organization", beta.id);
  apiRequest.mockImplementation(async (path: string) => {
    if (path === "organizations?limit=100") return page(firstPage, "next-cursor");
    if (path === "organizations?limit=100&cursor=next-cursor") return page([beta]);
    return page();
  });
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  expect(await screen.findByText("Welcome to Beta")).toBeTruthy();
  expect(screen.getByLabelText("Current organization").querySelectorAll("option")).toHaveLength(101);
  expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe(beta.id);
});

it("shows an error instead of treating a failed later page as a complete directory", async () => {
  apiRequest.mockImplementation(async (path: string) => {
    if (path.includes("cursor")) throw new ApiError(403, "FORBIDDEN");
    return page([acme], "next");
  });
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  expect(await screen.findByText("Workspace unavailable")).toBeTruthy();
  expect(screen.queryByRole("option", { name: /Acme/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("honors the navigation guard, then cancels the old tenant's reader and ignores its late result", async () => {
  let oldSignal: AbortSignal | undefined;
  let resolveOld!: (value: ReturnType<typeof page>) => void;
  const oldRead = new Promise<ReturnType<typeof page>>(resolve => { resolveOld = resolve; });
  apiRequest.mockImplementation(async (path: string, _method: string, _body: unknown, options?: { signal: AbortSignal }) => {
    if (path.startsWith("organizations?")) return page([acme, beta]);
    if (path.startsWith("organizations/org-1/projects")) { oldSignal = options?.signal; return oldRead; }
    if (path.startsWith("organizations/org-2/projects")) return page([{ id: "p2", projectKey: "B", title: "Beta project" }]);
    return page();
  });
  window.addEventListener("worksphere-organization-changing", event => event.preventDefault(), { once: true });
  render(<WorkspaceShell user={user}><WorkspacePage /></WorkspaceShell>);
  await screen.findByText("Welcome to Acme");
  await waitFor(() => expect(oldSignal).toBeDefined());
  const selector = screen.getByLabelText("Current organization") as HTMLSelectElement;
  fireEvent.change(selector, { target: { value: beta.id } });
  expect(selector.value).toBe(acme.id);
  expect(oldSignal?.aborted).toBe(false);
  fireEvent.change(selector, { target: { value: beta.id } });
  expect(await screen.findByText("Beta project")).toBeTruthy();
  expect(oldSignal?.aborted).toBe(true);
  await act(async () => resolveOld(page([{ id: "p1", projectKey: "A", title: "Private Acme project" }])));
  expect(screen.queryByText("Private Acme project")).toBeNull();
});

it("clears old queries and mutations when the verified identity is replaced", async () => {
  let client!: QueryClient;
  function CaptureClient() { client = useQueryClient(); return <WorkspacePage />; }
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([acme]) : page());
  const view = render(<WorkspaceShell user={user}><CaptureClient /></WorkspaceShell>);
  await screen.findByText("Welcome to Acme");
  const previous = client;
  await previous.getMutationCache().build(previous, {
    mutationFn: async () => "old result", gcTime: Infinity,
  }).execute(undefined);
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?") ? page([beta]) : page());
  view.rerender(<WorkspaceShell user={{ ...user, id: "user-2" }}><CaptureClient /></WorkspaceShell>);
  expect(screen.queryByText("Welcome to Acme")).toBeNull();
  expect(await screen.findByText("Welcome to Beta")).toBeTruthy();
  expect(client).not.toBe(previous);
  expect(previous.getQueryCache().getAll()).toHaveLength(0);
  expect(previous.getMutationCache().getAll()).toHaveLength(0);
});

it("clears and cancels an in-flight read at logout before the server responds", async () => {
  let client!: QueryClient;
  function CaptureClient() { client = useQueryClient(); return <WorkspacePage />; }
  let signal!: AbortSignal;
  let finishRead!: (value: ReturnType<typeof page>) => void;
  const pendingRead = new Promise<ReturnType<typeof page>>(resolve => { finishRead = resolve; });
  apiRequest.mockImplementation(async (path: string, _method: string, _body: unknown, options?: { signal: AbortSignal }) => {
    if (path.startsWith("organizations?")) { signal = options!.signal; return pendingRead; }
    return page();
  });
  logout.mockImplementation(async () => {
    getSessionGeneration.mockReturnValue(1);
    window.dispatchEvent(new Event("worksphere-session-invalidated"));
    await new Promise(() => {});
  });
  render(<WorkspaceShell user={user}><CaptureClient /></WorkspaceShell>);
  fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
  const button = screen.getByRole("button", { name: "Sign out" });
  await waitFor(() => expect(signal).toBeDefined());
  fireEvent.click(button);
  expect(signal.aborted).toBe(true);
  expect(screen.getByText("Signing out…")).toBeTruthy();
  await act(async () => finishRead(page([acme])));
  expect(client.getQueryData(workspaceKeys.organizations(session))).toBeUndefined();
  expect(screen.queryByText("Welcome to Acme")).toBeNull();
});

it("removes cached project data and rechecks the directory after access is revoked", async () => {
  let client!: QueryClient;
  function CaptureClient() { client = useQueryClient(); return <WorkspacePage />; }
  let revoked = false;
  apiRequest.mockImplementation(async (path: string) => {
    if (path.startsWith("organizations?")) return page(revoked ? [beta] : [acme, beta]);
    if (path.startsWith("organizations/org-1/projects")) {
      if (revoked) throw new ApiError(404, "NOT_FOUND");
      return page([{ id: "p1", projectKey: "A", title: "Only Acme" }]);
    }
    return page();
  });
  render(<WorkspaceShell user={user}><CaptureClient /></WorkspaceShell>);
  await screen.findByText("Only Acme");
  revoked = true;
  await act(async () => { await client.invalidateQueries({ queryKey: workspaceKeys.organization(session, acme.id) }); });
  expect(await screen.findByText("Welcome to Beta")).toBeTruthy();
  expect(screen.queryByText("Only Acme")).toBeNull();
  expect(client.getQueryData(workspaceKeys.projects(session, acme.id))).toBeUndefined();
});

it("unmounts the open tenant route when discovery confirms membership loss", async () => {
  let client!: QueryClient;
  let revoked = false;
  function CaptureClient() { client = useQueryClient(); return <h1>Private organization detail</h1>; }
  apiRequest.mockImplementation(async (path: string) => path.startsWith("organizations?")
    ? page(revoked ? [beta] : [acme, beta])
    : page());
  window.history.replaceState(null, "", "/api/workspace/organizations/org-1");
  try {
    render(<WorkspaceShell user={user}><CaptureClient /></WorkspaceShell>);
    await screen.findByRole("heading", { name: "Private organization detail" });
    client.setQueryData(workspaceKeys.detail(session, acme.id), acme);
    revoked = true;
    await act(async () => client.invalidateQueries({ queryKey: workspaceKeys.directory(session) }));
    expect(await screen.findByText("This organization is no longer available.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Private organization detail" })).toBeNull();
    expect(client.getQueryData(workspaceKeys.detail(session, acme.id))).toBeUndefined();
  } finally {
    window.history.replaceState(null, "", "/");
  }
});
