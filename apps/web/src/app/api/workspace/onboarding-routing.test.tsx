import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceQueryProvider } from "./workspace-query";
import * as authClient from "@/lib/auth-client";
import WorkspacePage from "./page";
import type { OrganizationAccess, Project } from "./workspace-context";

const { replace, state } = vi.hoisted(() => ({ replace: vi.fn(), state: {
  platformAdmin: false, loading: false, error: "", organizations: [] as object[],
  organization: null as OrganizationAccess | null, projects: [] as Project[], projectsLoading: false, projectsError: "", refresh: vi.fn(),
} }));
const router = { replace };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./workspace-context", () => ({ useWorkspace: () => state }));
vi.mock("./owner-getting-started", () => ({ OwnerGettingStarted: () => null }));

afterEach(cleanup);
beforeEach(() => {
  state.platformAdmin = false;
  state.loading = false;
  state.error = "";
  state.organizations = [];
  state.organization = null;
  state.projects = [];
  state.projectsError = "";
  state.refresh.mockReset();
  replace.mockReset();
});

it("waits for membership discovery and routes an empty workspace to first setup", () => {
  state.loading = true;
  const { rerender } = render(<WorkspacePage />);
  expect(replace).not.toHaveBeenCalled();
  state.loading = false;
  rerender(<WorkspacePage />);
  expect(replace).toHaveBeenCalledWith("/api/workspace/new-organization?first=1");
});

it("keeps a zero-membership platform administrator in the workspace", () => {
  state.platformAdmin = true;
  render(<WorkspacePage />);
  expect(screen.getByRole("link", { name: "Platform administration" }).getAttribute("href")).toBe("/api/workspace/platform");
  expect(replace).not.toHaveBeenCalled();
});

it("keeps membership discovery errors recoverable", () => {
  state.error = "Directory unavailable";
  render(<WorkspacePage />);
  expect(screen.getByRole("alert").textContent).toContain("Directory unavailable");
  expect(replace).not.toHaveBeenCalled();
});

it("offers a retry and hides project links when the project directory fails", async () => {
  const organization = { id: "org-1", name: "Acme", slug: "acme", createdAt: "2026-01-01", membership: { id: "m-1", role: "manager" } } as const;
  state.organizations = [organization];
  state.organization = organization;
  const project = { id: "p-1", organizationId: organization.id, projectKey: "OPS", title: "Operations", createdAt: "2026-01-01" };
  const request = vi.spyOn(authClient, "apiRequest").mockImplementation(async path => {
    if (path.includes("projects?")) throw new Error("Unavailable");
    throw new Error("Summary unavailable");
  });
  try {
    render(<WorkspaceQueryProvider userId="manager"><WorkspacePage /></WorkspaceQueryProvider>);
    expect(await screen.findByText("Could not load authorized projects.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Operations/ })).toBeNull();
    request.mockResolvedValue({ data: [project], nextCursor: null });
    fireEvent.click(screen.getByRole("button", { name: "Retry projects" }));
    expect((await screen.findByRole("link", { name: /Operations/ })).getAttribute("href")).toBe("/api/workspace/organizations/org-1/projects/p-1");
  } finally { request.mockRestore(); }
});
