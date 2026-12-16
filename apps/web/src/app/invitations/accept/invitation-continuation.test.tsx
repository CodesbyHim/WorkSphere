import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { InvitationContinuation } from "./invitation-continuation";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  apiRequest: vi.fn(),
  auth: { invitationSession: vi.fn(), invitationCapabilities: vi.fn(), login: vi.fn(), logout: vi.fn(), provisionInvitation: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: mocks.replace }) }));
vi.mock("@/lib/auth-client", async original => ({ ...await original<typeof import("@/lib/auth-client")>(),
  apiRequest: mocks.apiRequest, auth: mocks.auth }));

const token = "A".repeat(43);
const id = "00000000-013b-4000-8000-000000000001";
const user = { id, normalizedEmail: "recipient@example.test" };
const path = "/invitations/accept";
beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, "", `${path}#${token}`);
  localStorage.clear();
  sessionStorage.clear();
  mocks.auth.invitationSession.mockImplementation(async () => {
    expect(window.location.hash).toBe("");
    throw new ApiError(401, "AUTHENTICATION_FAILED");
  });
  mocks.auth.invitationCapabilities.mockResolvedValue({ manualProvisioning: false });
});
afterEach(cleanup);

it("removes the fragment before session checks and accepts through a POST before selecting the joined workspace", async () => {
  mocks.auth.invitationSession.mockResolvedValue(user);
  mocks.apiRequest.mockResolvedValue({ membership: { organizationId: id } });
  render(<InvitationContinuation />);
  const accept = await screen.findByRole("button", { name: "Accept invitation" });
  expect(location.hash).toBe("");
  fireEvent.click(accept);
  fireEvent.click(accept);
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(`/api/workspace/organizations/${id}`));
  expect(mocks.apiRequest).toHaveBeenCalledExactlyOnceWith("organizations/invitations/accept", "POST", { token }, { signal: expect.any(AbortSignal) });
  expect(localStorage.length + sessionStorage.length).toBe(0);
});

it("offers setup only when enabled and clears the password as soon as setup is submitted", async () => {
  mocks.auth.invitationCapabilities.mockResolvedValue({ manualProvisioning: true });
  mocks.auth.provisionInvitation.mockResolvedValue({ provisioned: true });
  render(<InvitationContinuation />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up a new account" }));
  fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Invite recipient" } });
  const input = screen.getByLabelText<HTMLInputElement>("Password");
  const password = "synthetic-invitation-password";
  fireEvent.change(input, { target: { value: password } });
  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Set up account" }));
  expect(input.value).toBe("");
  await screen.findByText(/Your account is ready/);
  expect(mocks.auth.provisionInvitation).toHaveBeenCalledExactlyOnceWith(token, "Invite recipient", password, expect.any(AbortSignal));
  expect(mocks.auth.login).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe("/login");
  expect(localStorage.length + sessionStorage.length).toBe(0);
});

it("allows setup for an emailed recipient and requires a matching confirmation", async () => {
  render(<InvitationContinuation />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up a new account" }));
  fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Invite recipient" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "synthetic-invitation-password" } });
  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "different-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Set up account" }));
  expect(await screen.findByText("Passwords do not match.")).toBeTruthy();
  expect(mocks.auth.provisionInvitation).not.toHaveBeenCalled();
});

it("explains invalid, expired, revoked, and used invitations returned by the API", async () => {
  mocks.auth.provisionInvitation.mockRejectedValue(new ApiError(409, "INVITATION_UNAVAILABLE"));
  render(<InvitationContinuation />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up a new account" }));
  fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Invite recipient" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "synthetic-invitation-password" } });
  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "synthetic-invitation-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Set up account" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/invalid, expired, revoked, already used/);
});
