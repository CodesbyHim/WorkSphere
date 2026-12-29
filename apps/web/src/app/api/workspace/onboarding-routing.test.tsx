import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WorkspacePage from "./page";

const { replace, state } = vi.hoisted(() => ({ replace: vi.fn(), state: {
  platformAdmin: false, loading: false, error: "", organizations: [] as object[],
  organization: null, projects: [], projectsLoading: false, projectsError: "", refresh: vi.fn(),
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
