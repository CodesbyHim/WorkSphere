import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { WorkspaceQueryProvider } from "./workspace-query";
import { TaskAttachments } from "./task-attachments";

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn(), apiUpload: vi.fn() }));
vi.mock("@/lib/auth-client", async original => ({ ...await original<typeof import("@/lib/auth-client")>(),
  apiRequest: mocks.apiRequest, apiUpload: mocks.apiUpload }));

const base = "organizations/org-1/projects/project-1";
const attachment = { id: "file-1", filename: "report.csv", contentType: "text/csv", sizeBytes: 25,
  createdAt: "2026-12-15T10:00:00.000Z" };
const owner = { id: "member-1", role: "owner" } as const;
const manager = { id: "manager-1", role: "manager" } as const;
const member = { id: "member-2", role: "member" } as const;
const view = (membership: typeof owner | typeof manager | typeof member = owner) => render(
  <WorkspaceQueryProvider userId="tester"><TaskAttachments base={base} taskId="task-1" membership={membership} /></WorkspaceQueryProvider>);

beforeEach(() => {
  mocks.apiRequest.mockReset(); mocks.apiUpload.mockReset();
  mocks.apiRequest.mockResolvedValue({ data: [attachment], nextCursor: null });
  mocks.apiUpload.mockResolvedValue({ attachment });
  vi.stubGlobal("confirm", vi.fn(() => true));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("uploads, refreshes the authoritative list, downloads through a short-lived URL and confirms deletion", async () => {
  let rows = [attachment];
  mocks.apiRequest.mockImplementation(async (path: string, method?: string) => {
    if (path.endsWith("/download")) return { url: "https://storage.example.test/signed", expiresInSeconds: 60 };
    if (method === "DELETE") { rows = []; return { deleted: true }; }
    if (path.includes("attachments?")) return { data: rows, nextCursor: null };
    return {};
  });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  view();
  expect(await screen.findByText("report.csv")).toBeTruthy();
  const file = new File(["a,b\n1,2\n"], "result.csv", { type: "text/csv" });
  fireEvent.change(screen.getByLabelText("Choose a file"), { target: { files: [file] } });
  await screen.findByText("Attachment uploaded.");
  expect(mocks.apiUpload).toHaveBeenCalledWith(`${base}/tasks/task-1/attachments`, file, "result.csv", "text/csv");
  expect(mocks.apiRequest.mock.calls.filter(([path]) => String(path).includes("/attachments?")).length).toBeGreaterThan(1);
  fireEvent.click(screen.getByRole("button", { name: "Download report.csv" }));
  await screen.findByText("Download opened. The link expires shortly.");
  expect(anchorClick).toHaveBeenCalledOnce();
  expect(mocks.apiRequest).toHaveBeenCalledWith(`${base}/tasks/task-1/attachments/file-1/download`);
  fireEvent.click(screen.getByRole("button", { name: "Delete report.csv" }));
  await screen.findByText("Attachment deletion requested.");
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.apiRequest).toHaveBeenCalledWith(`${base}/tasks/task-1/attachments/file-1`, "DELETE");
  expect(await screen.findByText("No attachments yet.")).toBeTruthy();
  anchorClick.mockRestore();
});

it("rejects unsupported and oversized files before sending them", async () => {
  view(); await screen.findByText("report.csv");
  const input = screen.getByLabelText("Choose a file");
  fireEvent.change(input, { target: { files: [new File(["no"], "bad.exe", { type: "application/octet-stream" })] } });
  expect((await screen.findByRole("alert")).textContent).toMatch(/Choose a PNG/);
  fireEvent.change(input, { target: { files: [new File([new Uint8Array(10_485_761)], "large.csv", { type: "text/csv" })] } });
  expect((await screen.findByRole("alert")).textContent).toMatch(/no larger than 10 MiB/);
  expect(mocks.apiUpload).not.toHaveBeenCalled();
});

it("keeps upload failures retryable and hides write controls from read-only roles", async () => {
  mocks.apiUpload.mockRejectedValueOnce(new ApiError(503, "STORAGE_UNAVAILABLE"));
  view(manager); await screen.findByText("report.csv");
  const input = screen.getByLabelText<HTMLInputElement>("Choose a file");
  const file = new File(["a,b\n"], "retry.csv", { type: "text/csv" });
  fireEvent.change(input, { target: { files: [file] } });
  expect((await screen.findByRole("alert")).textContent).toMatch(/storage is temporarily unavailable/);
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByText("Attachment uploaded.");
  cleanup();
  view(member); await screen.findByText("report.csv");
  expect(screen.queryByLabelText("Choose a file")).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete report.csv" })).toBeNull();
});

it("reports denied download access without navigating to a URL", async () => {
  mocks.apiRequest.mockImplementation((path: string) => path.endsWith("/download")
    ? Promise.reject(new ApiError(403, "FORBIDDEN")) : Promise.resolve({ data: [attachment], nextCursor: null }));
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  view(); await screen.findByText("report.csv");
  fireEvent.click(screen.getByRole("button", { name: "Download report.csv" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/permission/);
  expect(anchorClick).not.toHaveBeenCalled();
  anchorClick.mockRestore();
});
