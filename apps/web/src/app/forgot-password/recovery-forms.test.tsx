import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { IdentityEmailProof, IdentityEmailRequest } from "../identity-email-forms";

const api = vi.hoisted(() => ({
  requestPasswordReset: vi.fn(), checkPasswordReset: vi.fn(), completePasswordReset: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  auth: api,
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(); } },
}));
const token = "A".repeat(43);
function openProof() {
  window.history.replaceState({}, "", `/reset-password#${token}`);
  return render(<StrictMode><IdentityEmailProof flow="recovery" /></StrictMode>);
}
beforeEach(() => {
  vi.resetAllMocks();
  Object.values(api).forEach(mock => mock.mockResolvedValue(undefined));
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
});

it("acknowledges requests generically and delays resend", async () => {
  vi.useFakeTimers();
  render(<IdentityEmailRequest flow="recovery" />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "fixture@example.test" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send reset email" })); });
  expect(screen.getByRole("status").textContent).toContain("If this address can be used for password recovery");
  const resend = screen.getByRole<HTMLButtonElement>("button", { name: "Resend email" });
  expect(resend.disabled).toBe(true);
  await act(async () => { vi.advanceTimersByTime(90_000); });
  expect(resend.disabled).toBe(false);
  await act(async () => { fireEvent.click(resend); });
  expect(api.requestPasswordReset).toHaveBeenCalledTimes(2);
});

it("scrubs the in-memory proof, checks on Continue and requires a matching new password", async () => {
  openProof();
  expect(window.location.hash).toBe("");
  expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  expect(api.checkPasswordReset).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const input = await screen.findByLabelText("New password", { exact: true });
  const confirm = screen.getByLabelText("Confirm password");
  expect(api.completePasswordReset).not.toHaveBeenCalled();
  const submit = screen.getByRole("button", { name: "Reset password" });
  const password = "synthetic-matching-password";
  fireEvent.change(input, { target: { value: password } });
  fireEvent.change(confirm, { target: { value: "synthetic-different-password" } });
  fireEvent.click(submit);
  expect(screen.getByRole("alert").textContent).toContain("matching passwords");
  expect(api.completePasswordReset).not.toHaveBeenCalled();
  fireEvent.change(confirm, { target: { value: password } });
  fireEvent.click(submit);
  expect(await screen.findByRole("heading", { name: "Password updated" })).toBeTruthy();
  expect(api.completePasswordReset).toHaveBeenCalledWith(token, password, expect.any(AbortSignal));
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
});

it("offers a retry after an outage and a fresh request after an unusable proof", async () => {
  api.checkPasswordReset.mockRejectedValueOnce(new ApiError(503, "AUTH_UNAVAILABLE"))
    .mockRejectedValueOnce(new ApiError(400, "INVALID_OR_EXPIRED_LINK"));
  openProof();
  const proceed = screen.getByRole("button", { name: "Continue" });
  fireEvent.click(proceed);
  expect((await screen.findByRole("alert")).textContent).toContain("temporarily unavailable");
  fireEvent.click(proceed);
  expect((await screen.findByRole("status")).textContent).toContain("invalid or expired");
  expect(screen.getByRole("link", { name: "Request a new link" }).getAttribute("href")).toBe("/forgot-password");
});
