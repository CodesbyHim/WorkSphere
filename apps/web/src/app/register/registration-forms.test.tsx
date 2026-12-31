import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { RegistrationProof, RegistrationRequest } from "./registration-forms";

const api = vi.hoisted(() => ({ requestRegistration: vi.fn(), checkRegistration: vi.fn(), completeRegistration: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({
  auth: api,
  ApiError: class ApiError extends Error { constructor(public status: number, public code: string) { super(); } },
}));

const proof = "A".repeat(43);
const password = "synthetic-password-for-testing";
function openProof(fragment = proof) {
  window.history.replaceState({}, "", `/register/verify#${fragment}`);
  return render(<StrictMode><RegistrationProof /></StrictMode>);
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.values(api).forEach(mock => mock.mockResolvedValue(undefined));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

it("describes restricted demo access and acknowledges a request without claiming delivery", async () => {
  render(<RegistrationRequest restricted />);
  expect(screen.getByRole("heading", { name: "Demo registration" })).toBeTruthy();
  expect(screen.getByText(/limited to approved email addresses/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "fixture@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Request a link" }));
  expect(await screen.findByRole("heading", { name: "Request received" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toMatch(/^If this address/);
});

it("shows a pending email request and prevents resend until cooldown ends", async () => {
  vi.useFakeTimers();
  let resolve!: () => void;
  api.requestRegistration.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
  render(<RegistrationRequest />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "fixture@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Send verification email" }));
  expect((screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => resolve());
  expect(screen.getByRole("heading", { name: "Check your email" })).toBeTruthy();
  const resend = screen.getByRole<HTMLButtonElement>("button", { name: "Resend email" });
  expect(resend.disabled).toBe(true);
  expect(screen.getByText("You can resend after 90 seconds.")).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(90_000); });
  expect(resend.disabled).toBe(false);
  await act(async () => { fireEvent.click(resend); });
  expect(api.requestRegistration).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Change email address" }));
  expect(screen.getByLabelText("Email")).toBeTruthy();
});

it("scrubs the fragment and checks and creates only after their respective submissions", async () => {
  let resolveCheck!: () => void;
  api.checkRegistration.mockReturnValueOnce(new Promise<void>(done => { resolveCheck = done; }));
  openProof();
  expect(window.location.hash).toBe("");
  expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  expect(api.checkRegistration).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect((screen.getByRole("button", { name: "Checking link…" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => resolveCheck());
  expect(api.checkRegistration).toHaveBeenCalledTimes(1);
  expect(api.completeRegistration).not.toHaveBeenCalled();

  const submit = screen.getByRole("button", { name: "Create account" });
  fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Fixture" } });
  fireEvent.change(screen.getByLabelText("Password", { exact: true }), { target: { value: password } });
  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "different-password" } });
  fireEvent.click(submit);
  expect(screen.getByRole("alert").textContent).toContain("matching passwords");
  expect(api.completeRegistration).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: password } });
  fireEvent.click(submit);
  expect(await screen.findByRole("heading", { name: "Account created" })).toBeTruthy();
  expect(api.completeRegistration).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
});

it("shows a retryable error before treating an expired link as terminal", async () => {
  api.checkRegistration.mockRejectedValueOnce(new ApiError(503, "AUTH_UNAVAILABLE"))
    .mockRejectedValueOnce(new ApiError(400, "INVALID_OR_EXPIRED_LINK"));
  openProof();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect((await screen.findByRole("alert")).textContent).toContain("temporarily unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect((await screen.findByRole("status")).textContent).toContain("invalid or expired");
  expect(screen.getByRole("link", { name: "Request a new link" }).getAttribute("href")).toBe("/register");
  expect(api.completeRegistration).not.toHaveBeenCalled();
});

it("rejects a malformed fragment and removes it without contacting the API", () => {
  openProof("malformed");
  expect(window.location.hash).toBe("");
  expect(screen.getByRole("status").textContent).toContain("invalid or expired");
  expect(api.checkRegistration).not.toHaveBeenCalled();
});
