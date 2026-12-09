import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskActivity, type Activity } from "./task-activity";

const fetchApi = vi.fn<typeof fetch>();
const row: Activity = { id: "a", kind: "task.updated", occurredAt: "2026-12-09T10:00:00Z", acceptedVersion: 2,
  actorKind: "member", actor: { displayName: "Synthetic editor" }, delta: { title: { old: "Original", new: "Accepted" }, secret: "never render" } };
const page = (data: Activity[], nextCursor: string | null = null) => new Response(JSON.stringify({ data, nextCursor }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); fetchApi.mockReset(); });
function start() { vi.stubGlobal("fetch", fetchApi); return render(<TaskActivity path="tasks/one" />); }

it("renders authorized fields and versions, paginates in server order and handles unavailable actors", async () => {
  fetchApi.mockResolvedValueOnce(page([row], "a")).mockResolvedValueOnce(page([{ ...row, id: "b", actor: null, acceptedVersion: 3 }]));
  start();
  expect(screen.getByText("Loading activity…")).toBeTruthy();
  expect(await screen.findByText("Original → Accepted")).toBeTruthy();
  expect(screen.queryByText("never render")).toBeNull();
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText(/Unavailable actor/)).toBeTruthy();
  expect(String(fetchApi.mock.calls[1][0])).toContain("cursor=a");
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([expect.stringContaining("Version 2"), expect.stringContaining("Version 3")]);
});

it("shows empty and retryable failure states", async () => {
  fetchApi.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page([]));
  start();
  fireEvent.click(await screen.findByRole("button", { name: "Retry activity" }));
  expect(await screen.findByText("No activity yet.")).toBeTruthy();
});

it("rejects a late response after the task scope is replaced", async () => {
  let resolve!: (value: Response) => void;
  fetchApi.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; })).mockResolvedValueOnce(page([]));
  const view = start();
  view.rerender(<TaskActivity key="two" path="tasks/two" />);
  await screen.findByText("No activity yet.");
  await act(async () => { resolve(page([row])); });
  expect(screen.queryByText(/Synthetic editor/)).toBeNull();
});
