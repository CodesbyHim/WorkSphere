import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import NewOrganizationPage from "./new-organization/page";
import { OrganizationMembers } from "./organization-members";
import { OrganizationInvitations } from "./organization-invitations";
import { OrganizationSettings } from "./organization-settings";
import WorkspacePage from "./page";
import { WorkspaceShell } from "./workspace-shell";
import { workspaceKeys } from "./workspace-query";

const { apiRequest, navigate, replace, searchParams } = vi.hoisted(() => ({
  apiRequest: vi.fn(), navigate: vi.fn(), replace: vi.fn(), searchParams: vi.fn(),
}));
vi.mock("@/lib/auth-client", async (original) => ({
  ...await original<typeof import("@/lib/auth-client")>(),
  apiRequest,
  getSessionGeneration: () => 0,
  auth: { verifyWorkspace: async () => undefined, checkWorkspace: vi.fn() },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/api/workspace", useRouter: () => ({ push: navigate, replace }), useSearchParams: searchParams,
}));

const user = { id: "person-1", displayName: "Owner", normalizedEmail: "owner@example.test", platformAdmin: false };
const session = { userId: user.id, generation: 0 };
const joinedAt = "2026-01-01T01:02:03.000Z";
const organization = { id: "org-1", name: "Acme", slug: "acme", createdAt: joinedAt, membership: { id: "m-1", role: "owner", joinedAt } };
const member = { id: "m-2", role: "member", enabled: true, joinedAt, user: { displayName: "Taylor", normalizedEmail: "taylor@example.test" } };
const disabled = { ...member, id: "m-3", enabled: false, user: { displayName: "Riley", normalizedEmail: "riley@example.test" } };
const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor });
let client: QueryClient;
let owner: boolean;

function renderWorkspace(children: React.ReactNode) {
  function Capture() { client = useQueryClient(); return children; }
  render(<WorkspaceShell user={user}><Capture /></WorkspaceShell>);
}

beforeEach(() => {
  // jsdom exposes the element but omits the modal methods used by the browser.
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  window.localStorage.clear();
  apiRequest.mockReset();
  navigate.mockReset();
  replace.mockReset();
  searchParams.mockReset().mockReturnValue(new URLSearchParams());
  owner = true;
  apiRequest.mockImplementation(async (path: string) => {
    const current = { ...organization, membership: { ...organization.membership, role: owner ? "owner" : "manager" } };
    if (path.startsWith("organizations?")) return page([current]);
    if (path === "organizations/org-1") return { organization: current };
    if (path.includes("/memberships?")) return page([member, disabled]);
    return page([]);
  });
});
afterEach(cleanup);

it("sends only the field edited locally after an organization settings refresh", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  const remote = { ...organization, slug: "concurrent-slug" };
  renderWorkspace(<OrganizationSettings organizationId={organization.id} />);
  const name = await screen.findByRole("textbox", { name: "Organization name" });
  fireEvent.change(name, { target: { value: "Owner's draft" } });
  apiRequest.mockImplementation(async (path: string, method?: string) => {
    if (path === "organizations/org-1") return { organization: method === "PATCH" ? { ...remote, name: "Owner's draft" } : remote };
    return fallback(path);
  });
  await act(async () => client.invalidateQueries({ queryKey: workspaceKeys.detail(session, organization.id) }));
  expect(await screen.findByText("concurrent-slug")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await screen.findByText("Organization settings saved.");
  expect(apiRequest).toHaveBeenCalledWith("organizations/org-1", "PATCH", { name: "Owner's draft" });
});

it("offers first-organization creation, refreshes discovery, selects and navigates to the confirmed tenant", async () => {
  let created = false;
  apiRequest.mockImplementation(async (path: string, method: string) => {
    if (method === "POST") { created = true; return { organization }; }
    return page(path.startsWith("organizations?") && created ? [organization] : []);
  });
  renderWorkspace(<WorkspacePage />);
  const entry = await screen.findByRole("link", { name: "Create your first organization" });
  const destination = "/api/workspace/new-organization?first=1";
  expect(entry.getAttribute("href")).toBe(destination);
  expect(replace).toHaveBeenCalledWith(destination);
  cleanup();
  searchParams.mockReturnValue(new URLSearchParams("first=1"));
  renderWorkspace(<NewOrganizationPage />);
  await screen.findByRole("heading", { name: "Create your first organization" });
  fireEvent.change(screen.getByLabelText("Organization name"), { target: { value: "Acme" } });
  fireEvent.click(screen.getByRole("button", { name: "Create organization" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/api/workspace/organizations/org-1"));
  expect(apiRequest).toHaveBeenCalledWith("organizations", "POST", { name: "Acme", firstOrganization: true },
    { idempotencyKey: expect.any(String) });
  expect(window.localStorage.getItem("worksphere.organization")).toBe("org-1");
});

it("validates settings and retains both draft values after a duplicate slug", async () => {
  renderWorkspace(<OrganizationSettings organizationId={organization.id} />);
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Organization name" });
  const slug = screen.getByRole<HTMLInputElement>("textbox", { name: "Organization slug" });
  fireEvent.change(name, { target: { value: "Keep this name" } });
  fireEvent.change(slug, { target: { value: "!!!" } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Include at least one/);
  expect(slug.getAttribute("aria-invalid")).toBe("true");
  expect(apiRequest.mock.calls.some(([, method]) => method === "PATCH")).toBe(false);
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path, method, ...args) => method === "PATCH"
    ? Promise.reject(new ApiError(409, "CONFLICT"))
    : fallback(path, method, ...args));
  fireEvent.change(slug, { target: { value: " Duplicate Slug " } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect((await screen.findByText("That slug is already in use. Choose a different slug.")).id).toBe(slug.getAttribute("aria-describedby"));
  expect(apiRequest).toHaveBeenCalledWith("organizations/org-1", "PATCH", { name: "Keep this name", slug: "duplicate-slug" });
  expect(name.value).toBe("Keep this name");
  expect(slug.value).toBe(" Duplicate Slug ");
});

it("searches normalized directory pages and shows disabled account availability", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path: string, ...args) => {
    if (path.includes("cursor=next")) return page([disabled]);
    if (path.includes("search=missing")) return page([]);
    if (path.includes("/memberships?")) return page([member], "next");
    return fallback(path, ...args);
  });
  renderWorkspace(<OrganizationMembers organizationId={organization.id} />);
  await screen.findByRole("rowheader", { name: "Taylor" });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "  TAYLOR  " } });
  fireEvent.change(screen.getByRole("combobox", { name: "Role" }), { target: { value: "member" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("organizations/org-1/memberships?limit=25&search=taylor&role=member", "GET", undefined, { signal: expect.any(AbortSignal) }));
  const next = await screen.findByRole<HTMLButtonElement>("button", { name: "Next" });
  await waitFor(() => expect(next.disabled).toBe(false));
  fireEvent.click(next);
  expect(await screen.findByText("Disabled", { exact: true })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Transfer ownership to Riley" })).toBeNull();
  fireEvent.change(search, { target: { value: "missing" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  expect(await screen.findByText("No members match these filters.")).toBeTruthy();
});

it("labels removal consequences, restores trigger focus and requires a new review after stale confirmation", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path, method, ...args) => method === "DELETE"
    ? Promise.reject(new ApiError(409, "STALE_MEMBERSHIP"))
    : fallback(path, method, ...args));
  renderWorkspace(<OrganizationMembers organizationId={organization.id} />);
  const trigger = await screen.findByRole("button", { name: "Remove Taylor" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Remove member" });
  expect(dialog.textContent).toMatch(/ends active project grants, removes the member from team rosters, and clears their affected open-task assignments/);
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "Confirm removal" });
  fireEvent.click(confirm);
  expect(await screen.findByText(/Close this confirmation and review the directory/)).toBeTruthy();
  expect(confirm.disabled).toBe(true);
  expect(apiRequest).toHaveBeenCalledWith("organizations/org-1/memberships/m-2", "DELETE", {
    expected: { role: "member", joinedAt, enabled: true },
  });
});

it("keeps transfer credentials out of query and mutation caches and evicts admin pages after ownership loss", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  let rejectTransfer!: (reason: unknown) => void;
  const verification = new Promise((_resolve, reject) => { rejectTransfer = reject; });
  apiRequest.mockImplementation((path, method, ...args) => path.endsWith("/ownership-transfer")
    ? verification : fallback(path, method, ...args));
  renderWorkspace(<OrganizationMembers organizationId={organization.id} />);
  fireEvent.click(await screen.findByRole("button", { name: "Transfer ownership to Taylor" }));
  const dialog = screen.getByRole("dialog", { name: "Transfer ownership" });
  expect(dialog.textContent).toMatch(/your role will change to manager/);
  const input = within(dialog).getByLabelText<HTMLInputElement>("Current password");
  fireEvent.change(input, { target: { value: "synthetic-test-secret" } });
  const confirm = within(dialog).getByRole("button", { name: "Confirm ownership transfer" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(input.value).toBe("");
  expect(apiRequest.mock.calls.filter(([path]) => path.endsWith("/ownership-transfer"))).toHaveLength(1);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state.data))).not.toContain("synthetic-test-secret");
  await act(async () => rejectTransfer(new ApiError(403, "CREDENTIAL_VERIFICATION_FAILED")));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Could not verify your credentials/);
  owner = false;
  await act(async () => client.invalidateQueries({ queryKey: workspaceKeys.directory(session) }));
  expect(await screen.findByText("Organization administration is available to current owners.")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("link", { name: "Members" })).toBeNull();
  expect(client.getQueriesData({ queryKey: workspaceKeys.administration(session, organization.id) })).toHaveLength(0);
});

it("keeps one-time links outside query state and evicts invitation pages when the owner loses access", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  const token = "k".repeat(43);
  const invitation = { id: "invite-1", normalizedEmail: "outreach@example.test", offeredRole: "auditor",
    sponsor: { displayName: "Owner", membershipId: "m-1" }, state: "pending", createdAt: joinedAt, expiresAt: joinedAt };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  let created = false;
  apiRequest.mockImplementation((path, method, ...args) => {
    if (method === "POST") {
      created = true;
      return Promise.resolve({ invitation, token, invitationOrigin: "https://workspace.example.test" });
    }
    if (path.includes("/invitations?")) return Promise.resolve(page(created ? [invitation] : []));
    return fallback(path, method, ...args);
  });
  try {
    renderWorkspace(<OrganizationInvitations organizationId={organization.id} />);
    const submit = await screen.findByRole("button", { name: "Create invitation" });
    fireEvent.click(submit);
    await screen.findByText("Enter a valid email address.");
    fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "outreach@example.test" } });
    fireEvent.change(screen.getByLabelText("Role", { exact: true }), { target: { value: "auditor" } });
    fireEvent.click(submit);
    fireEvent.click(submit);
    const copy = await screen.findByRole("button", { name: "Copy invitation link" });
    await screen.findByRole("rowheader", { name: "outreach@example.test" });
    expect(apiRequest.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state.data)).includes(token)).toBe(false);
    fireEvent.click(copy);
    await screen.findByText(/Invitation link copied/);
    expect(writeText).toHaveBeenCalledWith(`https://workspace.example.test/invitations/accept#${token}`);
    expect(screen.queryByRole("button", { name: "Copy invitation link" })).toBeNull();
    expect(JSON.stringify(window.localStorage).includes(token)).toBe(false);
    owner = false;
    await act(async () => client.invalidateQueries({ queryKey: workspaceKeys.directory(session) }));
    await screen.findByText("Organization administration is available to current owners.");
    expect(screen.queryByRole("link", { name: "Invitations" })).toBeNull();
    expect(client.getQueriesData({ queryKey: workspaceKeys.administration(session, organization.id) })).toHaveLength(0);
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("reconciles an uncertain invitation write without repeating it or revealing an earlier token", async () => {
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path, method, ...args) => method === "POST"
    ? Promise.reject(new ApiError(503, "API_UNAVAILABLE")) : fallback(path, method, ...args));
  renderWorkspace(<OrganizationInvitations organizationId={organization.id} />);
  await screen.findByText("No invitations on this page.");
  fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "recipient@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Create invitation" }));
  await screen.findByText(/Creation could not be confirmed/);
  await waitFor(() => expect(apiRequest.mock.calls.filter(([path, method]) => path.includes("/invitations?") && method === "GET")).toHaveLength(2));
  expect(apiRequest.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Copy invitation link" })).toBeNull();
});

it("handles email invitations without expecting or exposing a bearer token and keeps management owner-only", async () => {
  const invitation = { id: "invite-email-1", normalizedEmail: "email-recipient@example.test", offeredRole: "member",
    sponsor: { displayName: "Owner", membershipId: "m-1" }, state: "pending", emailDeliveryStatus: "delivered", createdAt: joinedAt, expiresAt: joinedAt };
  const currentOrganization = { ...organization, membership: { ...organization.membership, role: owner ? "owner" : "manager" } };
  apiRequest.mockImplementation(async (path: string, method?: string) => {
    if (path.startsWith("organizations?")) return page([currentOrganization]);
    if (path === "organizations/org-1") return { organization: currentOrganization };
    if (method === "POST") return { invitation, invitationOrigin: "https://workspace.example.test" };
    if (path.includes("/invitations?")) return page([invitation]);
    return page([]);
  });
  renderWorkspace(<OrganizationInvitations organizationId={organization.id} />);
  await screen.findByRole("button", { name: "Create invitation" });
  fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "email-recipient@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Create invitation" }));
  expect(await screen.findByText(/Invitation created\. The recipient should receive an email/)).toBeTruthy();
  expect(await screen.findByText("Delivered")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy invitation link" })).toBeNull();
});

it("renders sanitized delivery outcomes and the legacy no-delivery state", async () => {
  const statuses = ["queued", "submitted", "delivered", "failed", "bounced", "uncertain", "cancelled", "compacted", null] as const;
  const rows = statuses.map((emailDeliveryStatus, index) => ({ id: `invite-${index}`, normalizedEmail: `person${index}@example.test`,
    offeredRole: "member", state: "pending", emailDeliveryStatus, sponsor: { displayName: "Owner", membershipId: "m-1" },
    createdAt: joinedAt, expiresAt: joinedAt }));
  const fallback = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation((path: string, ...args) => path.includes("/invitations?") ? page(rows) : fallback(path, ...args));
  renderWorkspace(<OrganizationInvitations organizationId={organization.id} />);
  for (const label of ["Email queued", "Accepted by provider", "Delivered", "Failed", "Bounced", "Outcome uncertain", "Cancelled", "History compacted", "No email delivery record"]) {
    expect(await screen.findByText(label)).toBeTruthy();
  }
});

it("does not expose invitation management to a non-owner", async () => {
  owner = false;
  renderWorkspace(<OrganizationInvitations organizationId={organization.id} />);
  expect(await screen.findByText("Organization administration is available to current owners.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create invitation" })).toBeNull();
});
