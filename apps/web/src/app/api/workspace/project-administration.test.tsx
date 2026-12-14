import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { WorkspaceShell } from "./workspace-shell";
import { ProjectAdministration } from "./project-administration";
import { workspaceKeys } from "./workspace-query";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", async original => ({ ...await original<typeof import("@/lib/auth-client")>(),
  apiRequest, getSessionGeneration: () => 0, auth: { verifyWorkspace: async () => undefined, checkWorkspace: vi.fn() } }));
vi.mock("next/navigation", () => ({ usePathname: () => "/api/workspace", useRouter: () => ({ push: vi.fn() }) }));
const user = { id: "owner", displayName: "Owner", normalizedEmail: "owner@example.test", platformAdmin: false };
const session = { userId: user.id, generation: 0 };
const organization = { id: "org", name: "Synthetic", slug: "synthetic", createdAt: "2026-01-01",
  membership: { id: "membership", role: "owner", joinedAt: "2026-01-01" } };
const project = { id: "hidden", title: "Hidden project", archivedAt: null, hasActiveGrant: false };
let role: string, granted: boolean, client: QueryClient;
const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor });
function open() {
  function Capture() { client = useQueryClient(); return <ProjectAdministration organizationId="org" />; }
  return render(<WorkspaceShell user={user}><Capture /></WorkspaceShell>);
}
beforeEach(() => {
  window.localStorage.clear(); role = "owner"; granted = false;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  apiRequest.mockReset().mockImplementation(async (path: string, method?: string) => {
    const org = { ...organization, membership: { ...organization.membership, role } };
    if (path.startsWith("organizations?")) return page([org]);
    if (path === "organizations/org") return { organization: org };
    if (method === "POST") { granted = true; return { grant: { active: true } }; }
    if (path.includes("/administration?")) {
      if (role !== "owner") throw new ApiError(403, "FORBIDDEN");
      return page([{ ...project, hasActiveGrant: granted }, { ...project, id: "archived", title: "Archived project", archivedAt: "2026-02-01" }]);
    }
    if (path === "organizations/org/projects/hidden") {
      if (!granted) throw new ApiError(404, "NOT_FOUND");
      return { project };
    }
    return page([]);
  });
});
afterEach(cleanup);
it("requires confirmation and reconciles directory and normal discovery before enabling navigation", async () => {
  open(); await screen.findByRole("heading", { name: "Hidden project" });
  expect(screen.getByRole("link", { name: "Project administration" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Open project" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant myself access to Archived project" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Grant myself access to Hidden project" }));
  await screen.findByRole("dialog", { name: "Grant yourself project access?" });
  expect(apiRequest.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Grant myself access to Hidden project" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm personal access grant" }));
  await screen.findByText("Personal project access confirmed. You can now open the project.");
  expect(apiRequest).toHaveBeenCalledWith("organizations/org/projects/hidden/grants", "POST", { membershipId: "membership" });
  expect(screen.getByRole("link", { name: "Open project" }).getAttribute("href")).toContain("/projects/hidden");
  expect(apiRequest.mock.calls.filter(([path]) => path === "organizations/org/projects?limit=100").length).toBeGreaterThan(1);
});
it.each([0, 409, 500])("reconciles uncertain or duplicate responses (%s) without replaying the mutation", async status => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation(async (path, method, ...args) => {
    if (method === "POST") { granted = true; throw new ApiError(status, "UNCERTAIN"); }
    return fallback(path, method, ...args);
  });
  open(); fireEvent.click(await screen.findByRole("button", { name: "Grant myself access to Hidden project" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm personal access grant" }));
  await screen.findByText("Personal project access confirmed. You can now open the project.");
  expect(apiRequest.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
});
it("does not claim access after a failed mutation or a failed authoritative check", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation(async (path, method, ...args) => {
    if (method === "POST") throw new ApiError(500, "FAILED");
    return fallback(path, method, ...args);
  });
  open(); fireEvent.click(await screen.findByRole("button", { name: "Grant myself access to Hidden project" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm personal access grant" }));
  await screen.findByText("Access could not be confirmed. Refresh the directory before trying again.");
  expect(screen.queryByRole("link", { name: "Open project" })).toBeNull();
});
it.each(["manager", "member", "auditor"])("denies direct rendering and owner navigation to %s", async value => {
  role = value; open();
  await screen.findByText("Organization administration is available to current owners.");
  expect(screen.queryByRole("link", { name: "Project administration" })).toBeNull();
  expect(apiRequest.mock.calls.some(([path]) => path.includes("/administration?"))).toBe(false);
});
it("withdraws directory cache and navigation when current owner authority is lost", async () => {
  open(); await screen.findByRole("heading", { name: "Hidden project" });
  role = "manager";
  await act(async () => { await client.invalidateQueries({ queryKey: workspaceKeys.directory(session) }); });
  await screen.findByText("Organization administration is available to current owners.");
  expect(screen.queryByText("Hidden project")).toBeNull();
  expect(screen.queryByRole("link", { name: "Project administration" })).toBeNull();
  await waitFor(() => expect(client.getQueriesData({ queryKey: workspaceKeys.administration(session, "org") })).toEqual([]));
});
it("scopes collection keys to session generation, tenant, filters and cursor", () => {
  const filters = { search: " Alpha ", limit: 25, cursor: null };
  const key = workspaceKeys.projectAdministration(session, "org", filters);
  expect(key).toEqual(workspaceKeys.projectAdministration(session, "org", { ...filters, search: "alpha" }));
  for (const other of [workspaceKeys.projectAdministration({ ...session, generation: 1 }, "org", filters),
    workspaceKeys.projectAdministration({ ...session, userId: "other" }, "org", filters),
    workspaceKeys.projectAdministration(session, "other", filters),
    workspaceKeys.projectAdministration(session, "org", { ...filters, cursor: "next" })]) expect(other).not.toEqual(key);
});
it("provides loading, empty and error feedback without displaying stale records", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  let resolve!: (value: unknown) => void;
  apiRequest.mockImplementation((path, ...args) => path.includes("/administration?")
    ? new Promise(done => { resolve = done; }) : fallback(path, ...args));
  open(); await screen.findByText(/Loading administrative projects/);
  await act(async () => resolve(page([])));
  await screen.findByText("No projects in this organization.");
  apiRequest.mockImplementation((path, ...args) => path.includes("/administration?")
    ? Promise.reject(new ApiError(400, "FAILED")) : fallback(path, ...args));
  fireEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
  await screen.findByText("Could not load administrative projects.");
});

it("cancels an in-flight page on demotion and prevents its late response from restoring cached records", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  open(); await screen.findByRole("heading", { name: "Hidden project" });
  let resolve!: (value: unknown) => void;
  let signal: AbortSignal | undefined;
  apiRequest.mockImplementation((path, method, body, options) => {
    if (path.includes("/administration?")) {
      signal = options?.signal;
      return new Promise(done => { resolve = done; });
    }
    return fallback(path, method, body, options);
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  role = "manager";
  await act(async () => { await client.invalidateQueries({ queryKey: workspaceKeys.directory(session) }); });
  await screen.findByText("Organization administration is available to current owners.");
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(page([project])));
  expect(screen.queryByText("Hidden project")).toBeNull();
  expect(client.getQueriesData({ queryKey: workspaceKeys.administration(session, "org") })).toEqual([]);
});
it("uses signed continuation values and resets pagination when a name search is applied", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path, ...args) => {
    if (!path.includes("/administration?")) return fallback(path, ...args);
    if (path.includes("cursor=")) return page([{ ...project, title: "Later project" }]);
    return page([project], "signed-cursor");
  });
  open(); await screen.findByRole("heading", { name: "Hidden project" });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("heading", { name: "Later project" });
  expect(apiRequest.mock.calls.some(([path]) => path.includes("cursor=signed-cursor"))).toBe(true);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find projects by name" }), { target: { value: " Hidden " } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByRole("heading", { name: "Hidden project" });
  expect(apiRequest.mock.calls.some(([path]) => path === "organizations/org/projects/administration?search=hidden&limit=25")).toBe(true);
  expect(screen.getByText("Page 1")).toBeTruthy();
});
it("reports an accepted grant as unconfirmed if access is lost before ordinary authorization succeeds", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path, method, ...args) => {
    if (method === "POST") return { grant: { active: true } };
    return fallback(path, method, ...args);
  });
  open(); fireEvent.click(await screen.findByRole("button", { name: "Grant myself access to Hidden project" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm personal access grant" }));
  await screen.findByText("Access changed before it could be confirmed. Refresh the directory before trying again.");
  expect(screen.queryByRole("link", { name: "Open project" })).toBeNull();
});

it("does not restart reads or populate the prior tenant cache after leaving during an uncertain mutation", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  let resolve!: (value: unknown) => void;
  apiRequest.mockImplementation((path, method, ...args) => method === "POST"
    ? new Promise(done => { resolve = done; }) : fallback(path, method, ...args));
  const view = open();
  fireEvent.click(await screen.findByRole("button", { name: "Grant myself access to Hidden project" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm personal access grant" }));
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  const reads = apiRequest.mock.calls.filter(([, method]) => method === "GET").length;
  view.unmount();
  await act(async () => resolve({ grant: { active: true } }));
  expect(apiRequest.mock.calls.filter(([, method]) => method === "GET")).toHaveLength(reads);
  expect(client.getQueryCache().getAll()).toEqual([]);
});
