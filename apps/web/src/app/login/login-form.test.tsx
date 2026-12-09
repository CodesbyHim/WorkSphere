import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { LoginForm } from "./login-form";
import { ApiError } from "@/lib/auth-client";

const { login, me } = vi.hoisted(() => ({ login: vi.fn(), me: vi.fn() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth-client", () => ({
  auth: { login, me },
  ApiError: class ApiError extends Error { constructor(public status: number) { super(); } },
  safeDestination: () => "/api/workspace",
}));

beforeEach(() => {
  login.mockReset();
  me.mockReset();
  me.mockRejectedValue(new ApiError(401, "AUTHENTICATION_FAILED"));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shows the sign-in form after session restoration fails", async () => {
  render(<LoginForm />);
  expect(await screen.findByLabelText("Email")).toBeTruthy();
  expect(screen.getByLabelText("Password")).toBeTruthy();
});

it("prevents duplicate submission and shows generic credential errors", async () => {
  let reject!: (reason: Error) => void;
  login.mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
  render(<LoginForm />);
  fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "member@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  fireEvent.submit(screen.getByRole("button", { name: "Signing in…" }).closest("form")!);
  expect(login).toHaveBeenCalledTimes(1);
  reject(new ApiError(401, "AUTHENTICATION_FAILED"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Email or password is incorrect."));
});

it("toggles password visibility", async () => {
  render(<LoginForm />);
  const input = await screen.findByLabelText("Password") as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Show password" }));
  expect(input.type).toBe("text");
});

it("shows a recoverable error when session restoration fails over the network", async () => {
  me.mockRejectedValue(new ApiError(0, "NETWORK_ERROR"));
  render(<LoginForm />);
  expect(await screen.findByLabelText("Email")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Unable to check your session");
});

it("exits the loading state when session restoration never settles", async () => {
  vi.useFakeTimers();
  me.mockReturnValue(new Promise(() => {}));
  render(<LoginForm />);
  expect(screen.getByRole("status").textContent).toContain("Checking your session");
  await act(async () => { vi.advanceTimersByTime(10_001); });
  expect(screen.getByLabelText("Email")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Unable to check your session");
});

it("finishes initialization under React Strict Mode", async () => {
  render(<StrictMode><LoginForm /></StrictMode>);
  expect(await screen.findByLabelText("Email")).toBeTruthy();
  expect(me).toHaveBeenCalledTimes(2);
});
