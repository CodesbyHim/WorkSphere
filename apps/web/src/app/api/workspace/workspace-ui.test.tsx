import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectPage } from "./workspace-ui";
import { TaskPage } from "./task-page";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));

afterEach(() => cleanup());
beforeEach(() => apiRequest.mockReset());

it("renders authorized project data and keeps auditors read-only", async () => {
  apiRequest.mockImplementation((path: string) => String(path).endsWith("/milestones?limit=100") ? Promise.resolve({ data: [] }) : String(path).endsWith("/tasks?limit=20") ? Promise.resolve({ data: [] }) : Promise.resolve({ project: { id: "p1", organizationId: "o1", projectKey: "OPS", title: "Operations", createdAt: "2026-01-01" } }));
  render(<ProjectPage organizationId="o1" projectId="p1" role="auditor" />);
  expect(await screen.findByText("Operations")).toBeTruthy();
  expect(screen.queryByText("New task")).toBeNull();
  expect(screen.queryByText("Add milestone")).toBeNull();
});

it("renders task version and does not expose edit controls", async () => {
  apiRequest.mockImplementation((path: string) => Promise.resolve(String(path).includes("/activity?") ? { data: [], nextCursor: null } : { task: { id: "t1", title: "Prepare release", description: "Notes", status: "TODO", priority: "HIGH", version: 4, dueOn: null, assigneeId: null, milestoneId: null } }));
  render(<TaskPage organizationId="o1" projectId="p1" taskId="t1" membership={{ id: "auditor", role: "auditor" }} />);
  expect(await screen.findByText("Prepare release")).toBeTruthy();
  expect(screen.getByText("4")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
