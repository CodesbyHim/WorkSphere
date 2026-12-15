"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { apiRequest, ApiError, auth, type User } from "@/lib/auth-client";

const input = "mt-1 block w-full rounded-lg border border-stone-400 px-3 py-2 focus-visible:outline-2 focus-visible:outline-teal-700";
const button = "rounded-lg bg-teal-800 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60";
const linkStyle = "font-medium text-teal-800 underline underline-offset-2";
type Action = "login" | "logout" | "accept" | "provision";

function failure(cause: unknown, action: Action) {
  if (cause instanceof ApiError) {
    if (cause.status === 429) return "Too many attempts. Wait a minute before trying again.";
    if (action === "login" && cause.status === 401) return "Email or password is incorrect.";
    if (action === "provision" && cause.status === 400) return "Check your display name and password.";
    if (action === "accept" && cause.status === 401) return "Check your session and try again.";
    if ((action === "accept" || action === "provision") && [404, 409].includes(cause.status)) {
      return action === "provision"
        ? "This invitation is invalid, expired, revoked, already used, or belongs to an existing account. Sign in with the invited email or ask the owner for a new invitation."
        : "This invitation is invalid, expired, revoked, already used, or does not match this account. Ask the owner for a new invitation if needed.";
    }
  }
  return action === "accept" || action === "provision"
    ? "The result could not be confirmed. Sign in and check your workspace access before trying again."
    : "The session could not be updated. Try again shortly.";
}

export function InvitationContinuation() {
  const router = useRouter();
  const token = useRef("");
  const [hasToken, setHasToken] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(true);
  const [sessionError, setSessionError] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [setup, setSetup] = useState(false);
  const [provisioned, setProvisioned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const sessionCheck = useRef(0);
  const sessionChecking = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const identityInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const fragment = window.location.hash.slice(1);
    if (fragment) {
      // Replace the current history entry before initiating any request.
      window.history.replaceState(window.history.state, "", window.location.pathname);
      if (/^[A-Za-z0-9_-]{43}$/.test(fragment)) token.current = fragment;
    }
    setHasToken(Boolean(token.current));
    function clear() {
      token.current = "";
      if (passwordInput.current) passwordInput.current.value = "";
      setHasToken(false);
      setBusy(false);
    }
    window.addEventListener("pagehide", clear);
    const timer = setTimeout(clear, 15 * 60_000);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", clear);
    };
  }, []);

  async function checkSession(signal?: AbortSignal) {
    const check = ++sessionCheck.current;
    const isCurrent = () => !signal?.aborted && sessionCheck.current === check;
    sessionChecking.current = true;
    setChecking(true);
    setSessionError(false);
    try {
      const identity = await auth.invitationSession(signal);
      if (isCurrent()) setUser(identity);
    } catch (cause) {
      if (!isCurrent()) return;
      setUser(null);
      setSessionError(!(cause instanceof ApiError && cause.status === 401));
    } finally {
      if (sessionCheck.current === check) sessionChecking.current = false;
      if (isCurrent()) setChecking(false);
    }
  }

  useEffect(() => {
    if (!hasToken) return;
    const controller = new AbortController();
    lifetime.current = controller;
    const check = () => {
      if (!pending.current && !sessionChecking.current) void checkSession(controller.signal);
    };
    void checkSession(controller.signal);
    window.addEventListener("worksphere-session-ended", check);
    return () => {
      controller.abort();
      window.removeEventListener("worksphere-session-ended", check);
    };
  }, [hasToken]);

  async function perform(action: Action, event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const signal = lifetime.current?.signal;
    if (pending.current || !token.current || !signal || signal.aborted) return;
    pending.current = true;
    setBusy(true);
    setError("");
    let navigating = false;
    try {
      if (action === "login" || action === "provision") {
        const identity = identityInput.current?.value.trim() ?? "";
        const password = passwordInput.current?.value ?? "";
        const confirmation = action === "provision" ? document.getElementById("invitation-password-confirmation") as HTMLInputElement | null : null;
        const repeatedPassword = confirmation?.value ?? "";
        if (passwordInput.current) passwordInput.current.value = "";
        if (confirmation) confirmation.value = "";
        if (action === "login") {
          const signedIn = await auth.login(identity, password);
          if (!signal.aborted) setUser(signedIn);
        } else {
          const length = Array.from(password).length;
          if (password !== repeatedPassword) {
            setError("Passwords do not match.");
            return;
          }
          if (!identity || identity.length > 120 || length < 15 || length > 128) {
            setError("Enter a display name and a password of 15 to 128 characters.");
            return;
          }
          await auth.provisionInvitation(token.current, identity, password, signal);
          if (signal.aborted) return;
          token.current = "";
          setProvisioned(true);
          setHasToken(false);
        }
      } else if (action === "logout") {
        await auth.logout();
        if (!signal.aborted) setUser(null);
      } else {
        const { membership } = await apiRequest<{ membership: { organizationId: string } }>(
          "organizations/invitations/accept", "POST", { token: token.current }, { signal });
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(membership.organizationId)) {
          throw new Error("Invalid organization response");
        }
        navigating = true;
        token.current = "";
        router.replace(`/api/workspace/organizations/${membership.organizationId}`);
      }
    } catch (cause) {
      if (!signal.aborted) {
        setError(failure(cause, action));
        if (action === "accept" && cause instanceof ApiError && cause.status === 401) void checkSession(signal);
      }
    } finally {
      if (!navigating) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  return <main className="grid min-h-dvh place-items-center px-5 py-10">
    <section className="w-full max-w-md space-y-5 rounded-2xl border border-stone-200 bg-white p-7 shadow-sm">
      <h1 className="text-3xl font-semibold">Workspace invitation</h1>
      {provisioned ? <>
        <p role="status">Your account is ready. Sign in with your invited email address and new password.</p>
        <Link href="/login" className={linkStyle}>Go to sign in</Link>
      </> : hasToken === null || (hasToken && checking) ? <p role="status">Checking your session…</p>
        : !hasToken ? <>
          <p>Open the original invitation link to continue. Ask the organization owner for a new link if you need one.</p>
          <Link href="/login" className={linkStyle}>Go to sign in</Link>
        </> : sessionError ? <>
          <p role="alert">Your session could not be checked.</p>
          <button type="button" className={button} onClick={() => void checkSession(lifetime.current?.signal)}>Try again</button>
        </> : user ? <>
          <p>Signed in as <strong className="break-all">{user.normalizedEmail}</strong>. Use the account that matches the invitation.</p>
          <div className="flex flex-wrap items-center gap-4">
            <button type="button" className={button} disabled={busy} onClick={() => void perform("accept")}>Accept invitation</button>
            <button type="button" className={linkStyle} disabled={busy} onClick={() => void perform("logout")}>Sign out to switch accounts</button>
          </div>
        </> : <>
          <p>{setup ? "Set up an account using the email address on this invitation." : "Sign in with the account that matches your invitation."}</p>
          <form key={setup ? "setup" : "sign-in"} method="post" className="space-y-4" onSubmit={event => void perform(setup ? "provision" : "login", event)}>
            <div>
              <label htmlFor="invitation-identity">{setup ? "Display name" : "Email"}</label>
              <input id="invitation-identity" ref={identityInput} required disabled={busy} className={input}
                type={setup ? "text" : "email"} autoComplete={setup ? "name" : "username"} maxLength={setup ? 120 : 320} />
            </div>
            <div>
              <label htmlFor="invitation-password">Password</label>
              <input id="invitation-password" ref={passwordInput} required disabled={busy} type="password" className={input}
                aria-describedby={setup ? "invitation-password-help" : undefined}
                autoComplete={setup ? "new-password" : "current-password"} maxLength={256} />
              {setup && <p id="invitation-password-help" className="mt-1 text-sm text-stone-700">Use 15 to 128 characters.</p>}
            </div>
            {setup && <div>
              <label htmlFor="invitation-password-confirmation">Confirm password</label>
              <input id="invitation-password-confirmation" required disabled={busy} type="password" className={input}
                autoComplete="new-password" maxLength={256} />
            </div>}
            <button type="submit" className={button} disabled={busy}>{setup ? "Set up account" : "Sign in"}</button>
          </form>
          <button type="button" className={linkStyle} disabled={busy}
            onClick={() => { setError(""); setSetup(value => !value); }}>{setup ? "Use an existing account" : "Set up a new account"}</button>
        </>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </section>
  </main>;
}
