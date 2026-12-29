import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, auth, type AccountProfile } from "@/lib/auth-client";
import { WorkspaceQueryProvider } from "../workspace-query";
import { AccountSettings } from "./account-settings";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/auth-client", async (original) => ({
  ...await original<typeof import("@/lib/auth-client")>(),
  auth: { account: vi.fn(), updateAccount: vi.fn(), changePassword: vi.fn(), requestEmailVerification: vi.fn() },
}));

const profile: AccountProfile = { id: "member-1", displayName: "Initial name", normalizedEmail: "fixture@example.test",
  emailVerifiedAt: null, canRequestEmailVerification: true, selfServiceRecoveryAvailable: false };
const current = "synthetic-current-password", replacement = "synthetic-new-password";

beforeEach(() => { vi.resetAllMocks(); vi.mocked(auth.account).mockResolvedValue(profile); });
afterEach(cleanup);

function mount() {
  render(<WorkspaceQueryProvider userId={profile.id}><AccountSettings /></WorkspaceQueryProvider>);
}
async function nameInput() { return screen.findByLabelText<HTMLInputElement>("Display name"); }
function enter(field: string, value: string) { fireEvent.change(screen.getByLabelText(field, { exact: true }), { target: { value } }); }
function click(button: string) { fireEvent.click(screen.getByRole("button", { name: button })); }

it("loads a self-only profile, validates and cancels edits, then refreshes after a trimmed save", async () => {
  vi.mocked(auth.updateAccount).mockResolvedValue({ ...profile, displayName: "Updated name" });
  mount();
  expect(screen.getByRole("status").textContent).toContain("Loading account settings");
  const name = await nameInput();
  expect(screen.getByLabelText<HTMLInputElement>("Primary email").readOnly).toBe(true);
  enter("Display name", "  ");
  click("Save changes");
  expect(screen.getByRole("alert").textContent).toContain("1 to 120 characters");
  expect(auth.updateAccount).not.toHaveBeenCalled();
  click("Cancel");
  expect(name.value).toBe(profile.displayName);
  enter("Display name", "  Updated name  ");
  click("Save changes");
  expect(await screen.findByText("Profile saved.")).toBeTruthy();
  expect(auth.updateAccount).toHaveBeenCalledWith("Updated name");
  expect(name.value).toBe("Updated name");
  expect(refresh).toHaveBeenCalledOnce();
});

it("shows a recoverable load failure and keeps the profile draft after a rejected save", async () => {
  vi.mocked(auth.account).mockRejectedValueOnce(new ApiError(400, "INVALID_BODY"));
  vi.mocked(auth.updateAccount).mockRejectedValue(new ApiError(503, "AUTH_UNAVAILABLE"));
  mount();
  expect((await screen.findByRole("alert")).textContent).toContain("Could not load account settings");
  click("Try again");
  const name = await nameInput();
  enter("Display name", "Draft name");
  click("Save changes");
  expect((await screen.findByRole("alert")).textContent).toContain("Could not save your profile");
  expect(name.value).toBe("Draft name");
  expect(refresh).not.toHaveBeenCalled();
});

it("requests verification with current-password proof, clears the field and enforces cooldown", async () => {
  vi.mocked(auth.requestEmailVerification).mockResolvedValue({ accepted: true });
  mount();
  await nameInput();
  expect(screen.getByText("Unverified", { exact: true })).toBeTruthy();
  expect(screen.getByText(/Self-service password recovery is unavailable/)).toBeTruthy();
  enter("Current password for verification", current);
  click("Send verification email");
  expect(auth.requestEmailVerification).toHaveBeenCalledWith(current);
  expect((await screen.findByRole("status")).textContent).toContain("If a link can be sent");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Resend verification email" }).disabled).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>("Current password for verification").value).toBe("");
});

it("shows verified and recovery status from effective account capabilities", async () => {
  vi.mocked(auth.account).mockResolvedValue({ ...profile, canRequestEmailVerification: false, emailVerifiedAt: "2026-12-29T00:00:00.000Z",
    selfServiceRecoveryAvailable: true });
  mount();
  await nameInput();
  expect(screen.getByText("Verified", { exact: true })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send verification email" })).toBeNull();
  expect(screen.getByRole("link", { name: "Reset password" }).getAttribute("href")).toBe("/forgot-password");
});

it("validates password length and confirmation and clears inputs after a rejected credential write", async () => {
  vi.mocked(auth.changePassword).mockRejectedValue(new ApiError(401, "AUTHENTICATION_FAILED"));
  mount();
  await nameInput();
  enter("Current password", current);
  enter("New password", "short");
  enter("Confirm new password", "short");
  click("Change password");
  expect(screen.getByRole("alert").textContent).toContain("15 to 128 characters");
  enter("New password", replacement);
  click("Change password");
  expect(screen.getByRole("alert").textContent).toContain("must match");
  expect(auth.changePassword).not.toHaveBeenCalled();
  enter("Confirm new password", replacement);
  click("Change password");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not confirm your current password"));
  expect(auth.changePassword).toHaveBeenCalledWith(current, replacement);
  for (const label of ["Current password", "New password", "Confirm new password"]) {
    expect(screen.getByLabelText<HTMLInputElement>(label, { exact: true }).value).toBe("");
  }
});
