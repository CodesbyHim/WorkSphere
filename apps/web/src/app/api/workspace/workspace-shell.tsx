"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { auth, type User } from "@/lib/auth-client";
import { WorkspaceProvider, useWorkspace } from "./workspace-context";
import { LiveEvents, useLiveHint } from "./live-events";
import { NotificationInbox } from "./notification-inbox";

export function WorkspaceShell({ user, children }: { user: User; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const leave = () => window.location.replace("/login");
    window.addEventListener("worksphere-session-ended", leave);
    return () => window.removeEventListener("worksphere-session-ended", leave);
  }, []);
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
  return <WorkspaceProvider key={user.id}><WorkspaceFrame user={user} busy={busy} error={error} logout={logout}>{children}</WorkspaceFrame></WorkspaceProvider>;
}

function WorkspaceFrame({ user, children, busy, error, logout }: { user: User; children: ReactNode; busy: boolean; error: string; logout: () => void }) {
  const { organizations, organization, selectOrganization, refresh } = useWorkspace();
  const [leavingOrganization, setLeavingOrganization] = useState(false);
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
  return <LiveEvents key={organization?.id ?? "none"} organizationId={organization?.id ?? ""} membershipId={organization?.membership?.id ?? ""} onAccess={refresh}><AccessReconciliation organizationId={organization?.id ?? ""} refresh={refresh} /><div className="min-h-dvh md:flex">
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
            {!organizations.length && <option value="">No organizations</option>}
            {organizations.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.membership?.role ?? "unavailable"}</option>)}
          </select>
        </label>
        {organization?.membership && <NotificationInbox key={`${user.id}:${organization.id}`} organizationId={organization.id} />}
        <button type="button" onClick={logout} disabled={busy} className="rounded-lg border border-stone-300 px-4 py-2 font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60">{busy ? "Signing out…" : "Sign out"}</button>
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
