"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, auth, type User } from "@/lib/auth-client";
import { WorkspaceProvider, useWorkspace } from "./workspace-context";
import { WorkspaceQueryProvider } from "./workspace-query";
import { LiveEvents, useLiveHint } from "./live-events";
import { NotificationInbox } from "./notification-inbox";

export function WorkspaceShell({ user, children }: { user: User; children: ReactNode }) {
  return <WorkspaceSession key={user.id} user={user}>{children}</WorkspaceSession>;
}

function WorkspaceSession({ user, children }: { user: User; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const leaving = useRef(false);
  const leave = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    setEnded(true);
    window.location.replace("/login");
  }, []);
  useEffect(() => {
    const checkSession = () => {
      // Detect a replaced cookie even if this tab missed the broadcast.
      try { auth.checkWorkspace(); } catch { leave(); }
    };
    window.addEventListener("worksphere-session-ended", leave);
    window.addEventListener("pageshow", checkSession);
    window.addEventListener("focus", checkSession);
    document.addEventListener("visibilitychange", checkSession);
    return () => {
      window.removeEventListener("worksphere-session-ended", leave);
      window.removeEventListener("pageshow", checkSession);
      window.removeEventListener("focus", checkSession);
      document.removeEventListener("visibilitychange", checkSession);
    };
  }, [leave]);
  async function logout() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await auth.logout();
    } catch {
      setError("Could not sign out. Please try again.");
      setBusy(false);
    }
  }
  if (ended) return <main role="status" className="p-8">Session changed. Redirecting…</main>;
  return <VerifiedWorkspace userId={user.id} onUnauthorized={leave}>
    {busy && <main role="status" className="p-8">Signing out…</main>}
    <div hidden={busy}>
      <WorkspaceQueryProvider userId={user.id}>
        <WorkspaceProvider paused={busy}><WorkspaceFrame user={user} error={error} logout={logout}>{children}</WorkspaceFrame></WorkspaceProvider>
      </WorkspaceQueryProvider>
    </div>
  </VerifiedWorkspace>;
}

function VerifiedWorkspace({ userId, onUnauthorized, children }: {
  userId: string; onUnauthorized: () => void; children: ReactNode;
}) {
  const [state, setState] = useState<"pending" | "verified" | "unavailable">("pending");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    auth.verifyWorkspace(userId, controller.signal).then(() => {
      if (!controller.signal.aborted) setState("verified");
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
      else setState("unavailable");
    });
    return () => controller.abort();
  }, [attempt, onUnauthorized, userId]);
  if (state === "verified") return children;
  if (state === "unavailable") return <main className="p-8"><p role="alert">Could not verify your workspace session.</p>
    <button type="button" className="mt-3 rounded-lg border border-stone-300 px-4 py-2" onClick={() => {
      setState("pending");
      setAttempt(value => value + 1);
    }}>Try again</button>
  </main>;
  return <main role="status" className="p-8">Checking your workspace session…</main>;
}

function WorkspaceFrame({ user, children, error, logout }: { user: User; children: ReactNode; error: string; logout: () => void }) {
  const { organizations, organization, loading, error: discoveryError, selectOrganization, refresh } = useWorkspace();
  const [leavingOrganization, setLeavingOrganization] = useState(false);
  const organizationId = organization?.id ?? "";
  const lastOrganization = useRef("");
  useLayoutEffect(() => {
    if (!loading) lastOrganization.current = organizationId;
  }, [loading, organizationId]);
  const role = organization?.membership?.role;
  const label = role ? role[0].toUpperCase() + role.slice(1) : user.platformAdmin ? "Platform administrator" : "No organization membership";
  function switchOrganization(id: string) {
    if (!window.dispatchEvent(new Event("worksphere-organization-changing", { cancelable: true }))) return;
    selectOrganization(id);
    if (window.location.pathname.startsWith("/api/workspace/organizations/")) {
      setLeavingOrganization(true);
      window.location.assign(`/api/workspace/organizations/${id}`);
    }
  }
  return <LiveEvents key={loading ? lastOrganization.current : organizationId} organizationId={organizationId} membershipId={organization?.membership?.id ?? ""} onAccess={refresh}><AccessReconciliation organizationId={organizationId} refresh={refresh} /><div className="min-h-dvh md:flex">
    <aside className="border-b border-stone-200 bg-white p-5 md:min-h-dvh md:w-64 md:border-b-0 md:border-r md:p-7">
      <a href="/api/workspace" className="text-xl font-bold tracking-tight text-teal-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal-700">WorkSphere</a>
      <nav aria-label="Main navigation" className="mt-5 md:mt-10">
        <a href="/api/workspace" aria-current="page" className="block rounded-lg bg-teal-50 px-4 py-3 font-medium text-teal-900 focus-visible:outline-2 focus-visible:outline-teal-700">Workspace</a>
        {role === "owner" && <a href={`/api/workspace/organizations/${organization?.id}`} className="mt-2 block rounded-lg px-4 py-3 text-stone-700 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-teal-700">Organization management</a>}
        {role && role !== "owner" && <a href={`/api/workspace/organizations/${organization?.id}`} className="mt-2 block rounded-lg px-4 py-3 text-stone-700 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-teal-700">Authorized projects</a>}
        {role === "owner" && <a href={`/api/workspace/organizations/${organization?.id}`} className="mt-2 block rounded-lg px-4 py-3 text-stone-700 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-teal-700">Projects</a>}
      </nav>
    </aside>
    <div className="min-w-0 flex-1">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 bg-white px-5 py-4 sm:px-8">
        <div><p className="font-medium">{user.displayName}</p><p className="text-sm text-stone-600">{user.normalizedEmail}</p><p className="text-xs text-stone-600">{label}</p></div>
        <label className="flex items-center gap-2 text-sm font-medium text-stone-700">Organization
          <select aria-label="Current organization" value={organization?.id ?? ""} onChange={(event) => switchOrganization(event.target.value)} disabled={!organizations.length || leavingOrganization} className="rounded-lg border border-stone-300 bg-white px-3 py-2 focus-visible:outline-2 focus-visible:outline-teal-700">
            {!organization && <option value="">{loading ? "Loading organizations…" : discoveryError ? "Organizations unavailable" : organizations.length ? "Select an organization" : "No organizations"}</option>}
            {organizations.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.membership?.role ?? "unavailable"}</option>)}
          </select>
        </label>
        {organization?.membership && <NotificationInbox key={`${user.id}:${organization.id}`} organizationId={organization.id} />}
        <button type="button" onClick={logout} className="rounded-lg border border-stone-300 px-4 py-2 font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700">Sign out</button>
        {error && <p role="alert" className="w-full text-sm text-red-700">{error}</p>}
      </header>
      <main className="mx-auto max-w-6xl p-5 sm:p-8">{leavingOrganization ? <p role="status">Switching organization…</p> : children}</main>
    </div>
  </div></LiveEvents>;
}

function AccessReconciliation({ organizationId, refresh }: { organizationId: string; refresh: () => void }) {
  useLiveHint(useCallback(hint => { if (organizationId && hint.organizationId === organizationId && hint.type === "reconcile") refresh(); }, [organizationId, refresh]));
  return null;
}
