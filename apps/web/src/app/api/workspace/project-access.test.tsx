import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { NewTaskPage } from "./workspace-ui";
import { ProjectAccess } from "./project-access";
import { WorkspaceQueryProvider } from "./workspace-query";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth-client", async original => ({
  ...await original<typeof import("@/lib/auth-client")>(), apiRequest: vi.fn(),
}));
vi.mock("./workspace-context", () => ({ useWorkspace: () => ({ refresh: vi.fn() }) }));
const base = "organizations/one/projects/project";
const membershipId = "00000000-013b-4000-8000-000000000021";
const candidate = { memberId: membershipId, role: "member", displayName: "Available member" };
const page = (data: unknown[]) => ({ data, nextCursor: null });

function open() {
  render(<WorkspaceQueryProvider userId="owner"><ProjectAccess base={base} reload={vi.fn()} /></WorkspaceQueryProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Manage project access" }));
}
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("shows account availability, validates selection and hides access controls on permission loss", async () => {
  vi.mocked(apiRequest).mockImplementation(async (path, method) => {
    if (method === "POST") throw new ApiError(403, "FORBIDDEN");
    return path.includes("/grant-candidates?") ? page([candidate]) : page([{
      memberId: "disabled", grantedAt: "2026-12-01T12:00:00.000Z",
      member: { role: "auditor", user: { displayName: "Previous member", enabled: false } },
    }]);
  });
  open();
  expect(await screen.findByText("auditor", { exact: true })).toBeTruthy();
  expect(screen.getByText("Disabled", { exact: true })).toBeTruthy();
  const grant = await screen.findByRole("button", { name: "Grant project access" });
  fireEvent.click(grant);
  await screen.findByText("Select a member.");
  fireEvent.change(screen.getByLabelText("Eligible member"), { target: { value: membershipId } });
  fireEvent.click(grant);
  await screen.findByText("Project access settings are no longer available.");
  expect(apiRequest).toHaveBeenCalledWith(base + "/grants", "POST", { membershipId });
  expect(screen.queryByText("Previous member")).toBeNull();
  expect(screen.queryByLabelText("Eligible member")).toBeNull();
});

it("shows an empty directory and never automatically repeats an uncertain grant", async () => {
  vi.mocked(apiRequest).mockImplementation(async (path, method) => {
    if (method === "POST") throw new ApiError(0, "NETWORK");
    return page(path.includes("/grant-candidates?") ? [candidate] : []);
  });
  open();
  await screen.findByText("No current grants.");
  fireEvent.change(await screen.findByLabelText("Eligible member"), { target: { value: membershipId } });
  fireEvent.click(screen.getByRole("button", { name: "Grant project access" }));
  await screen.findByText(/Could not confirm this change/);
  expect(vi.mocked(apiRequest).mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
});

it.each([401, 404])("rechecks writer access after POST %i without replay or premature draft loss", async status => {
  let submitted = false;
  vi.mocked(apiRequest).mockImplementation(async (path, method) => {
    if (method === "POST") {
      submitted = true;
      throw new ApiError(status, "REJECTED");
    }
    if (path.includes("/milestones")) return page([]);
    if (submitted && status === 404) throw new ApiError(404, "NOT_FOUND");
    return page(submitted ? [] : [candidate]);
  });
  render(<WorkspaceQueryProvider userId="manager"><NewTaskPage organizationId="one" projectId="project" role="manager" /></WorkspaceQueryProvider>);
  await screen.findByText("Available member");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Preserve title" } });
  fireEvent.click(screen.getByRole("button", { name: "Create task" }));
  if (status === 404) {
    await screen.findByText(/no longer available for task creation/);
    expect(screen.queryByDisplayValue("Preserve title")).toBeNull();
  } else {
    await screen.findByText(/No eligible assignees/);
    expect(screen.getByDisplayValue("Preserve title")).toBeTruthy();
  }
  expect(vi.mocked(apiRequest).mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
});
