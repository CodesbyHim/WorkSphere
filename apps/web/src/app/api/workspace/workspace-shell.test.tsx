import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceShell } from "./workspace-shell";

const { apiRequest, logout } = vi.hoisted(() => ({ apiRequest: vi.fn(), logout: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({
  apiRequest,
  auth: { logout },
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } },
}));

const user = { id: "user-1", normalizedEmail: "owner@example.test", displayName: "Owner", platformAdmin: false };

beforeEach(() => { apiRequest.mockReset(); logout.mockReset(); window.localStorage.clear(); });
afterEach(() => cleanup());

it("shows owner navigation and project data returned for the active organization", async () => {
  apiRequest.mockImplementation((path: string) => path.startsWith("organizations?")
    ? Promise.resolve({ data: [{ id: "org-1", name: "Acme", slug: "acme", createdAt: "2026-01-01", membership: { id: "m-1", role: "owner" } }] })
    : Promise.resolve({ data: [{ id: "project-1", organizationId: "org-1", projectKey: "OPS", title: "Operations", createdAt: "2026-01-01" }] }));
  render(<WorkspaceShell user={user}><p>Dashboard</p></WorkspaceShell>);
  expect(await screen.findByText("Organization management")).toBeTruthy();
  expect(screen.getByText("Projects")).toBeTruthy();
  await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("organizations/org-1/projects?limit=100"));
  expect(screen.getByLabelText("Current organization")).toBeTruthy();
});

it("keeps platform administrators without memberships in platform context", async () => {
  apiRequest.mockResolvedValue({ data: [] });
  render(<WorkspaceShell user={{ ...user, platformAdmin: true }}><p>Dashboard</p></WorkspaceShell>);
  expect(await screen.findByText("No organizations")).toBeTruthy();
  expect(screen.getByText("Platform administrator")).toBeTruthy();
  expect(screen.queryByText("Organization management")).toBeNull();
});

it("accepts only an authorized organization preference when switching context", async () => {
  window.localStorage.setItem("worksphere.organization", "unavailable");
  apiRequest.mockImplementation((path: string) => path.startsWith("organizations?")
    ? Promise.resolve({ data: [
      { id: "org-1", name: "Acme", slug: "acme", createdAt: "2026-01-01", membership: { id: "m-1", role: "auditor" } },
      { id: "org-2", name: "Beta", slug: "beta", createdAt: "2026-01-01", membership: { id: "m-2", role: "member" } },
    ] }) : Promise.resolve({ data: [] }));
  render(<WorkspaceShell user={user}><p>Dashboard</p></WorkspaceShell>);
  await waitFor(() => expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe("org-1"));
  fireEvent.change(screen.getByLabelText("Current organization"), { target: { value: "org-2" } });
  expect((screen.getByLabelText("Current organization") as HTMLSelectElement).value).toBe("org-2");
  expect(window.localStorage.getItem("worksphere.organization")).toBe("org-2");
});
