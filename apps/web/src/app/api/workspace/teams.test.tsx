import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { TeamDetails, TeamDirectory } from "./teams";
import { WorkspaceShell } from "./workspace-shell";
import { invalidateWorkspaceQueries, workspaceKeys } from "./workspace-query";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/auth-client", async (original) => ({
  ...await original<typeof import("@/lib/auth-client")>(),
  apiRequest: request,
  getSessionGeneration: () => 0,
  auth: { verifyWorkspace: async () => undefined, checkWorkspace: vi.fn() },
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/api/workspace", useRouter: () => ({ push: vi.fn() }) }));

const user = { id: "person", displayName: "Owner", normalizedEmail: "owner@example.test", platformAdmin: false };
const session = { userId: user.id, generation: 0 };
const joinedAt = "2026-01-01T01:02:03.000Z";
const organizationId = "org-a";
const teamsPath = "organizations/org-a/teams";
const teamId = "team-1";
const team = { id: teamId, organizationId, name: "Operations", createdAt: joinedAt, rosterCount: 1 };
const member = { id: "one", role: "member", user: { displayName: "Taylor" } };
const candidate = { id: "later", role: "auditor", user: { displayName: "Riley" } };
const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor });
let client: QueryClient;
let role: string;
let currentTeam: typeof team;

function renderWorkspace(children: React.ReactNode) {
  function Capture() { client = useQueryClient(); return children; }
  return render(<WorkspaceShell user={user}><Capture /></WorkspaceShell>);
}

beforeEach(() => {
  window.localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  role = "owner";
  currentTeam = team;
  request.mockReset();
  request.mockImplementation(async (path: string) => {
    if (path.startsWith("organizations?")) return page([
      { id: organizationId, name: "Acme", slug: "acme", membership: { id: "owner-id", role } },
      { id: "org-b", name: "Branch", slug: "branch", membership: { id: "branch-id", role: "member" } },
    ]);
    if (path === `${teamsPath}/${teamId}`) return { team: currentTeam };
    if (path.includes("/eligible-members?")) return path.includes("cursor=next") ? page([candidate]) : page([member], "next");
    if (path.includes("/memberships?")) return page([{ memberId: member.id, joinedAt, member: { ...member, enabled: false } }]);
    if (path.startsWith(`${teamsPath}?`)) return path.includes("search=missing") ? page([]) : page([currentTeam]);
    return page([]);
  });
});
afterEach(cleanup);

it("renders the directory, validates a new team and retains the draft after a duplicate conflict", async () => {
  const fallback = request.getMockImplementation()!;
  request.mockImplementation((path, method, ...args) => method === "POST"
    ? Promise.reject(new ApiError(409, "TEAM_NAME_TAKEN"))
    : fallback(path, method, ...args));
  renderWorkspace(<TeamDirectory organizationId={organizationId} />);
  expect((await screen.findByRole("link", { name: "Operations" })).getAttribute("href")).toContain("/teams/team-1");
  fireEvent.click(screen.getByRole("button", { name: "Create team" }));
  const form = screen.getByRole("form", { name: "Create team" });
  const input = within(form).getByLabelText<HTMLInputElement>("Team name");
  fireEvent.click(within(form).getByRole("button", { name: "Create team" }));
  expect((await within(form).findByRole("alert")).textContent).toBe("Enter a team name.");
  expect(request.mock.calls.some(([, method]) => method === "POST")).toBe(false);
  fireEvent.change(input, { target: { value: "  Operations " } });
  fireEvent.click(within(form).getByRole("button", { name: "Create team" }));
  await within(form).findByText("A team with this name already exists.");
  expect(input.value).toBe("  Operations ");
  expect(request).toHaveBeenCalledWith(teamsPath, "POST", { name: "Operations" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Search team names" }), { target: { value: "missing" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("No matching teams.");
});

it("shows disabled accounts and supports a candidate on the next page and confirmed removal", async () => {
  renderWorkspace(<TeamDetails organizationId={organizationId} teamId={teamId} />);
  await screen.findByText(/Disabled/);
  fireEvent.click(screen.getByRole("button", { name: "Add team member" }));
  const picker = screen.getByRole("region", { name: "Add team member" });
  await within(picker).findByRole("button", { name: "Add Taylor" });
  fireEvent.click(within(picker).getByRole("button", { name: "Next" }));
  fireEvent.click(await within(picker).findByRole("button", { name: "Add Riley" }));
  await screen.findByText("Riley was added to the team.");
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove Taylor" }).disabled).toBe(false));
  expect(request).toHaveBeenCalledWith(`${teamsPath}/${teamId}/memberships`, "POST", { membershipId: candidate.id });
  fireEvent.click(screen.getByRole("button", { name: "Remove Taylor" }));
  const dialog = screen.getByRole("dialog", { name: "Remove team member" });
  expect(dialog.textContent).toContain("Remove Taylor from Operations?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm removal" }));
  await screen.findByText("Taylor was removed from the team.");
  expect(request).toHaveBeenCalledWith(`${teamsPath}/${teamId}/memberships/one`, "DELETE", { expectedJoinedAt: joinedAt });
});

it("preserves a stale rename draft until the owner reviews the latest value", async () => {
  const fallback = request.getMockImplementation()!;
  request.mockImplementation((path, method, ...args) => {
    if (method === "PATCH" && currentTeam === team) {
      currentTeam = { ...team, name: "Remote name" };
      return Promise.reject(new ApiError(409, "TEAM_CHANGED"));
    }
    return fallback(path, method, ...args);
  });
  renderWorkspace(<TeamDetails organizationId={organizationId} teamId={teamId} />);
  fireEvent.click(await screen.findByRole("button", { name: "Rename team" }));
  const input = screen.getByLabelText<HTMLInputElement>("Team name");
  fireEvent.change(input, { target: { value: "My draft" } });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save team name" });
  fireEvent.click(save);
  const review = await screen.findByRole<HTMLButtonElement>("button", { name: /reviewed value/ });
  expect(input.value).toBe("My draft");
  expect(save.disabled).toBe(true);
  await waitFor(() => expect(review.disabled).toBe(false));
  fireEvent.click(review);
  fireEvent.click(save);
  await screen.findByText("Team name saved.");
  expect(request).toHaveBeenCalledWith(`${teamsPath}/${teamId}`, "PATCH", { name: "My draft", expectedName: "Remote name" });
});

it("purges owner-only pages after role loss and clears team data after switching organizations", async () => {
  renderWorkspace(<TeamDetails organizationId={organizationId} teamId={teamId} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add team member" }));
  await screen.findByRole("button", { name: "Add Taylor" });
  const privateKey = workspaceKeys.teamCandidates(session, organizationId);
  expect(client.getQueriesData({ queryKey: privateKey })).toHaveLength(1);
  role = "manager";
  await act(async () => invalidateWorkspaceQueries(client, workspaceKeys.directory(session)));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Add Taylor" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Rename team" })).toBeNull();
  expect(client.getQueriesData({ queryKey: privateKey })).toEqual([]);
  expect(screen.getByRole("heading", { name: "Operations" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Current organization"), { target: { value: "org-b" } });
  await waitFor(() => expect(client.getQueriesData({ queryKey: workspaceKeys.teams(session, organizationId) })).toEqual([]));
  expect(screen.queryByRole("heading", { name: "Operations" })).toBeNull();
});

it("shows loading and a recoverable directory error", async () => {
  const fallback = request.getMockImplementation()!;
  let fail: (reason: unknown) => void = () => undefined;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  request.mockImplementation((path, ...args) => path.startsWith(`${teamsPath}?`) ? pending : fallback(path, ...args));
  renderWorkspace(<TeamDirectory organizationId={organizationId} />);
  await screen.findByText("Loading teams…");
  fail(new ApiError(429, "RATE_LIMITED"));
  await screen.findByText("Could not load teams.");
  request.mockImplementation(fallback);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("link", { name: "Operations" });
});
