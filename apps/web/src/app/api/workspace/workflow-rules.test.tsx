import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowRules } from "./workflow-rules";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ apiRequest, ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } } }));
const org = "00000000-0000-4000-8000-000000000001", project = "00000000-0000-4000-8000-000000000002";
const rule = { id: "00000000-0000-4000-8000-000000000003", projectId: project, fromStatus: "TODO", toStatus: "IN_PROGRESS", recipientPolicy: "assignee", enabled: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" };

beforeEach(() => { apiRequest.mockReset(); });
afterEach(() => cleanup());

it("lets a project owner create and disable a rule through the API", async () => {
  apiRequest.mockImplementation((_path: string, method?: string, body?: { enabled?: boolean }) => method === "POST" ? Promise.resolve({ rule }) : method === "PATCH" ? Promise.resolve({ rule: { ...rule, enabled: body?.enabled } }) : Promise.resolve({ data: [rule], nextCursor: null }));
  render(<WorkflowRules organizationId={org} projectId={project} role="owner" />);
  await screen.findByText(/To do → In progress/);
  fireEvent.click(screen.getByRole("button", { name: "Create rule" }));
  await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(`organizations/${org}/projects/${project}/workflow-rules`, "POST", { fromStatus: "TODO", toStatus: "IN_PROGRESS", recipientPolicy: "assignee", enabled: true }));
  fireEvent.click(screen.getByRole("button", { name: "Disable rule" }));
  await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(`organizations/${org}/projects/${project}/workflow-rules/${rule.id}`, "PATCH", { enabled: false }));
});

it("hides management from readers and rejects identical transitions", async () => {
  apiRequest.mockResolvedValue({ data: [rule], nextCursor: null });
  const view = render(<WorkflowRules organizationId={org} projectId={project} role="auditor" />);
  await screen.findByText(/To do → In progress/);
  expect(screen.queryByRole("button", { name: "Create rule" })).toBeNull();
  view.unmount();
  render(<WorkflowRules organizationId={org} projectId={project} role="manager" />);
  await screen.findByRole("button", { name: "Create rule" });
  fireEvent.change(screen.getByLabelText("New to status"), { target: { value: "TODO" } });
  fireEvent.click(screen.getByRole("button", { name: "Create rule" }));
  expect(screen.getByRole("alert").textContent).toContain("two different statuses");
  expect(apiRequest).not.toHaveBeenCalledWith(expect.any(String), "POST", expect.anything());
});
