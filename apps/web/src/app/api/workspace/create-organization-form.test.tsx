import { useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { CreateOrganizationForm } from "./create-organization-form";
import { organizationDirectory } from "./organization-queries";
import { useWorkspaceQuerySession, WorkspaceQueryProvider } from "./workspace-query";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/auth-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth-client")>(),
  apiRequest,
}));

afterEach(cleanup);
beforeEach(() => { apiRequest.mockReset(); sessionStorage.clear(); });

function setup(children = <CreateOrganizationForm />) {
  render(<WorkspaceQueryProvider userId="user-1">{children}</WorkspaceQueryProvider>);
  const name = screen.getByRole<HTMLInputElement>("textbox", { name: "Organization name" });
  return {
    name,
    change: (value: string) => fireEvent.change(name, { target: { value } }),
    submit: () => fireEvent.submit(name.form!),
  };
}

it.each([
  ["   ", "Enter an organization name."],
  ["a".repeat(121), "Use 120 characters or fewer."],
  ["---", "Include at least one letter A–Z or a number."],
])("validates the name before sending a write", async (value, message) => {
  const form = setup();
  form.change(value);
  form.submit();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(message);
  expect(form.name.getAttribute("aria-describedby")).toBe(alert.id);
  expect(form.name.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(form.name);
  expect(apiRequest).not.toHaveBeenCalled();
});

it("trims values, prevents duplicate submission, and refetches discovery after success", async () => {
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  let created = false;
  apiRequest.mockImplementation(async (_path: string, method: string) => {
    if (method === "POST") { await pending; created = true; return { organization: { id: "new", name: "New Workspace" } }; }
    return { nextCursor: null, data: created ? [{ id: "new", name: "New Workspace" }] : [] };
  });
  function DirectoryCount() {
    const session = useWorkspaceQuerySession();
    const directory = useQuery(organizationDirectory(session));
    return <p>Organizations available: {directory.data?.length ?? "loading"}</p>;
  }
  const form = setup(<><DirectoryCount /><CreateOrganizationForm /></>);
  await screen.findByText("Organizations available: 0");
  form.change("  New Workspace  ");
  form.submit();
  form.submit();
  const busy = await screen.findByRole<HTMLButtonElement>("button", { name: "Creating…" });
  expect(busy.disabled).toBe(true);
  expect(apiRequest.mock.calls.filter(([, method]) => method === "POST")).toEqual([
    ["organizations", "POST", { name: "New Workspace" }],
  ]);
  await act(async () => complete());
  await screen.findByText("Organizations available: 1");
  expect(await screen.findByText(/Organization created/)).toBeTruthy();
  expect(form.name.value).toBe("");
});

it.each([
  [400, "INVALID_BODY", "Enter a valid organization name."],
  [409, "CONFLICT", "That workspace identifier is already in use. Choose another."],
  [403, "PRIVATE_PROVIDER_DETAIL", "You do not have access to create an organization."],
  [429, "RATE_LIMITED", "Too many requests. Wait before trying again."],
  [503, "UNAVAILABLE", "Creation could not be confirmed. Check the organization selector before trying again."],
])("sanitizes API status %i, keeps entered values and requires an explicit new attempt", async (status, code, message) => {
  apiRequest.mockRejectedValueOnce(new ApiError(status, code, "private trace"));
  const form = setup();
  form.change("  Keep this value  ");
  form.submit();
  expect((await screen.findByRole("alert")).textContent).toBe(message);
  expect(screen.queryByText(/PRIVATE_PROVIDER_DETAIL|private trace/)).toBeNull();
  expect(form.name.value).toBe("  Keep this value  ");
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create organization" }).disabled).toBe(false));
  expect(apiRequest).toHaveBeenCalledTimes(1);
});

it("validates the workspace identifier and retains the first-create key after an uncertain response", async () => {
  apiRequest.mockRejectedValueOnce(new ApiError(0, "NETWORK_ERROR"))
    .mockResolvedValueOnce({ organization: { id: "first", name: "Workshop" } });
  const form = setup(<CreateOrganizationForm first displayName="Founder" />);
  const slug = screen.getByRole<HTMLInputElement>("textbox", { name: /Workspace identifier/ });
  form.change("Workshop");
  fireEvent.change(slug, { target: { value: "Invalid Slug" } });
  form.submit();
  expect((await screen.findByRole("alert")).textContent).toContain("lowercase letters");
  expect(apiRequest).not.toHaveBeenCalled();
  fireEvent.change(slug, { target: { value: "workshop" } });
  form.submit();
  expect((await screen.findByRole("alert")).textContent).toContain("could not be confirmed");
  expect(slug.value).toBe("workshop");
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create organization" }).disabled).toBe(false));
  cleanup();
  const retry = setup(<CreateOrganizationForm first displayName="Founder" />);
  retry.change("Workshop");
  fireEvent.change(screen.getByRole("textbox", { name: /Workspace identifier/ }), { target: { value: "workshop" } });
  retry.submit();
  await screen.findByText(/Organization created/);
  expect(apiRequest.mock.calls[0]).toEqual(apiRequest.mock.calls[1]);
  expect(apiRequest.mock.calls[0][2]).toEqual({ name: "Workshop", slug: "workshop", firstOrganization: true });
  expect(apiRequest.mock.calls[0][3].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
});
