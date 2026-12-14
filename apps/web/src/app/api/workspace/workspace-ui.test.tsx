import { cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AnalyticsPanel, ProjectPage } from "./workspace-ui";
import { TaskPage } from "./task-page";
import { WorkspaceQueryProvider } from "./workspace-query";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, getSessionGeneration: () => 0,
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));
const render = (element: React.ReactElement) => rtlRender(element, {
  wrapper: ({ children }) => <WorkspaceQueryProvider userId="fixture">{children}</WorkspaceQueryProvider>,
});

afterEach(() => cleanup());
beforeEach(() => apiRequest.mockReset());

const metrics = {
  result: {
    health: { completionPercentage: 50, statusDistribution: { TODO: 1, IN_PROGRESS: 0, IN_REVIEW: 0, DONE: 1, BLOCKED: 0 }, overdueIncomplete: 1, taskCount: 2, observationDate: "2026-12-10" },
    workload: { byAssignee: [{ assigneeId: "member-opaque-id", open: 1, overdue: 1 }], unassigned: { open: 0, overdue: 0 } },
    cycleTime: { count: 1, missingHistoryCount: 0, meanSeconds: 86400, medianSeconds: 86400, unit: "seconds" },
    delivery: { completedCount: 1, onTimeCount: 1, lateCount: 0, withoutDueDateCount: 0, onTimeRate: 1, lateRate: 0, observationPeriod: { asOf: "2026-12-10T12:00:00Z" } },
  },
  freshness: { snapshotDate: "2026-12-10", asOf: "2026-12-10T12:00:00Z", computedAt: "2026-12-10T12:01:00Z", stale: false },
  job: null,
};

it("renders all analytics categories with units, denominators, and freshness", async () => {
  apiRequest.mockResolvedValue(metrics);
  render(<AnalyticsPanel organizationId="o1" projectId="p1" role="member" />);
  expect(await screen.findByText("50.0%")).toBeTruthy();
  expect(screen.getByText("1 overdue incomplete of 2 tasks")).toBeTruthy();
  expect(screen.getByText(/1 open · 1 overdue/)).toBeTruthy();
  expect(screen.getByText("Mean: 1 days")).toBeTruthy();
  expect(screen.getByText("1 completed")).toBeTruthy();
  expect(screen.getByText(/Snapshot 2026-12-10/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Refresh analytics" })).toBeNull();
});

it("shows unavailable metrics and empty data without misleading zeros", async () => {
  apiRequest.mockResolvedValue({
    result: {
      health: { completionPercentage: null, statusDistribution: { TODO: 0, IN_PROGRESS: 0, IN_REVIEW: 0, DONE: 0, BLOCKED: 0 }, overdueIncomplete: 0, taskCount: 0, observationDate: "2026-12-10" },
      workload: { byAssignee: [], unassigned: { open: 0, overdue: 0 } },
      cycleTime: { count: 0, missingHistoryCount: 0, meanSeconds: null, medianSeconds: null, unit: "seconds" },
      delivery: { completedCount: 0, onTimeCount: 0, lateCount: 0, withoutDueDateCount: 0, onTimeRate: null, lateRate: null, observationPeriod: { asOf: "2026-12-10T12:00:00Z" } },
    },
    freshness: null,
    job: null,
  });
  render(<AnalyticsPanel organizationId="o1" projectId="p1" role="auditor" />);
  expect(await screen.findByText("Unavailable")).toBeTruthy();
  expect(screen.getByText("Mean: Unavailable")).toBeTruthy();
  expect(screen.getByText(/On-time: Unavailable · Late: Unavailable/)).toBeTruthy();
  expect(screen.getByText("No assigned open tasks.")).toBeTruthy();
});

it("shows pending and sanitized failed states with refresh restricted to managers", async () => {
  apiRequest.mockResolvedValueOnce({ ...metrics, job: { id: "job", state: "pending", snapshotDate: "2026-12-10", attempts: 0 } });
  const { rerender } = render(<AnalyticsPanel organizationId="o1" projectId="p1" role="owner" />);
  expect(await screen.findByText("Analytics refresh is pending.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh analytics" })).toBeTruthy();
  apiRequest.mockResolvedValueOnce({ ...metrics, job: { id: "job", state: "failed", snapshotDate: "2026-12-10", attempts: 8, errorCode: "FASTAPI_UNAVAILABLE" } });
  rerender(<AnalyticsPanel organizationId="o1" projectId="p2" role="auditor" />);
  expect(await screen.findByText(/Analytics refresh failed: FASTAPI_UNAVAILABLE/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Refresh analytics" })).toBeNull();
});

it("submits a refresh only when the authorized control is used", async () => {
  let reads = 0;
  apiRequest.mockImplementation((path: string) => String(path).endsWith("/refresh")
    ? Promise.resolve({ job: { id: "job", state: "pending", snapshotDate: "2026-12-10", attempts: 0 } })
    : Promise.resolve(reads++ === 0 ? metrics : {
      ...metrics, job: { id: "job", state: "pending", snapshotDate: "2026-12-10", attempts: 0 },
    }));
  render(<AnalyticsPanel organizationId="o1" projectId="p1" role="manager" />);
  await screen.findByText("50.0%");
  fireEvent.click(screen.getByRole("button", { name: "Refresh analytics" }));
  expect(await screen.findByText("Analytics refresh is pending.")).toBeTruthy();
  expect(apiRequest).toHaveBeenCalledWith(
    "organizations/o1/projects/p1/analytics/refresh", "POST", {},
  );
});

it("ignores stale analytics responses after organization or project changes", async () => {
  let resolveFirst!: (value: typeof metrics) => void;
  apiRequest.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce({ ...metrics, result: { ...metrics.result, health: { ...metrics.result.health, completionPercentage: 75 } } });
  const { rerender } = render(<AnalyticsPanel organizationId="o1" projectId="p1" role="member" />);
  rerender(<AnalyticsPanel organizationId="o2" projectId="p2" role="member" />);
  expect(await screen.findByText("75.0%")).toBeTruthy();
  resolveFirst({ ...metrics, result: { ...metrics.result, health: { ...metrics.result.health, completionPercentage: 10 } } });
  await Promise.resolve();
  expect(screen.getByText("75.0%")).toBeTruthy();
  expect(screen.queryByText("10.0%")).toBeNull();
});

it("renders authorized project data and keeps auditors read-only", async () => {
  apiRequest.mockImplementation((path: string) => /\/(milestones|tasks)\?/.test(path) ? Promise.resolve({ data: [] }) : Promise.resolve({ project: { id: "p1", organizationId: "o1", projectKey: "OPS", title: "Operations", createdAt: "2026-01-01" } }));
  render(<ProjectPage organizationId="o1" projectId="p1" role="auditor" />);
  expect(await screen.findByText("Operations")).toBeTruthy();
  expect(screen.queryByText("New task")).toBeNull();
  expect(screen.queryByText("Add milestone")).toBeNull();
});

it("renders task version and does not expose edit controls", async () => {
  apiRequest.mockImplementation((path: string) => Promise.resolve(/\/(activity|tasks)\?/.test(path) ? { data: [], nextCursor: null } : { task: { id: "t1", title: "Prepare release", description: "Notes", status: "TODO", priority: "HIGH", version: 4, dueOn: null, assigneeId: null, milestoneId: null } }));
  render(<TaskPage organizationId="o1" projectId="p1" taskId="t1" membership={{ id: "auditor", role: "auditor" }} />);
  expect(await screen.findByText("Prepare release")).toBeTruthy();
  expect(screen.getByText("4")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
