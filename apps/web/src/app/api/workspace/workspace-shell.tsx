"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, auth, type User } from "@/lib/auth-client";
import { organizationRouteId, WorkspaceProvider, useWorkspace } from "./workspace-context";
import { invalidateTeamQueries, useWorkspaceQuerySession, WorkspaceQueryProvider, workspaceKeys, withdrawAuditQueries } from "./workspace-query";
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
        <WorkspaceProvider paused={busy} user={user}><WorkspaceFrame user={user} error={error} logout={logout}>{children}</WorkspaceFrame></WorkspaceProvider>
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
  const { organizations, organization, loading, error: discoveryError, selectOrganization, refresh, reconcile } = useWorkspace();
  const pathname = usePathname();
  const router = useRouter();
  const [navigationOpen, setNavigationOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [switching, startSwitch] = useTransition();
  useEffect(() => setNavigationOpen(false), [pathname]);
  const organizationId = organization?.id ?? "";
  const lastOrganization = useRef("");
  useLayoutEffect(() => {
    if (!loading) lastOrganization.current = organizationId;
  }, [loading, organizationId]);
  const role = organization?.membership?.role;
  const label = role ? role[0].toUpperCase() + role.slice(1) : user.platformAdmin ? "Platform administrator" : "No organization membership";
  const base = "/api/workspace";
  const creationPath = `${base}/new-organization`;
  const accountPath = `${base}/account`;
  const routeOrganizationId = organizationRouteId(pathname);
  const routeAccessLost = routeOrganizationId && !loading &&
    !organizations.some(item => item.id === routeOrganizationId);
  const organizationPath = `${base}/organizations/${organizationId}`;
  const groups = [
    { label: "Work", links: [
      { href: base, label: "Workspace" },
      ...(role && !switching ? [
        { href: organizationPath, label: role === "owner" ? "Projects" : "Authorized projects" },
        { href: `${organizationPath}/teams`, label: "Teams" },
      ] : []),
    ] },
    { label: "Administration", links: [
      ...(role === "owner" && !switching ? [
        { href: `${organizationPath}/project-administration`, label: "Project administration" },
        { href: `${organizationPath}/settings`, label: "Organization management" },
        { href: `${organizationPath}/members`, label: "Members" },
        { href: `${organizationPath}/invitations`, label: "Invitations" },
        { href: `${organizationPath}/audit`, label: "Audit history" },
      ] : []),
      ...(user.platformAdmin ? [{ href: `${base}/platform`, label: "Platform administration" }] : []),
    ] },
    { label: "Account", links: [
      { href: accountPath, label: "Account settings" },
      { href: creationPath, label: "Create an organization" },
    ] },
  ];
  function allowNavigation() {
    return window.dispatchEvent(new Event("worksphere-organization-changing", { cancelable: true }));
  }
  function switchOrganization(id: string) {
    if (switching || !allowNavigation() || !selectOrganization(id)) return;
    if (routeOrganizationId) {
      startSwitch(() => router.push(`${base}/organizations/${id}`));
    }
  }
  let main = children;
  if (switching) main = <p role="status">Switching organization…</p>;
  else if (loading && routeOrganizationId) main = <p role="status">Loading your workspace…</p>;
  else if (routeAccessLost) main = <div className="space-y-3">
    <p role="alert" className="rounded-lg bg-red-50 p-4 text-red-800">{discoveryError || "This organization is no longer available."}</p>
    {discoveryError && <button type="button" onClick={refresh} className="rounded-lg border border-stone-300 px-4 py-2">Try again</button>}
  </div>;
  const workspaceKey = pathname === creationPath || pathname === accountPath ? pathname : loading ? lastOrganization.current : organizationId;
  return <LiveEvents organizationId={organizationId} membershipId={organization?.membership?.id ?? ""} onAccess={refresh}><AccessReconciliation organizationId={organizationId} reconcile={reconcile} /><div key={workspaceKey} className="workspace-frame min-h-dvh md:grid">
    <a href="#workspace-main" className="workspace-skip-link">Skip to main content</a>
    <aside className="workspace-rail" onKeyDown={event => {
      if (navigationOpen && event.key === "Escape") {
        event.preventDefault();
        setNavigationOpen(false);
        menuButton.current?.focus();
      }
    }}>
      <div className="flex items-center justify-between gap-3">
        <Link href={base} translate="no" onNavigate={event => {
          if (pathname !== base && !allowNavigation()) event.preventDefault();
          else setNavigationOpen(false);
        }} className="workspace-brand"><span className="workspace-brand-mark" aria-hidden="true">W</span>WorkSphere</Link>
        <button ref={menuButton} type="button" aria-controls="workspace-main-navigation" aria-expanded={navigationOpen}
          aria-label={navigationOpen ? "Close main navigation" : "Open main navigation"}
          onClick={() => setNavigationOpen(value => !value)}
          className="workspace-menu-button md:hidden">
          {navigationOpen ? "Close" : "Menu"}
        </button>
      </div>
      <nav id="workspace-main-navigation" aria-label="Main navigation"
        className={`workspace-navigation ${navigationOpen ? "block" : "hidden"} md:block`}>
        {groups.filter(group => group.links.length).map(group => <div key={group.label} className="workspace-nav-group">
          <p>{group.label}</p>
          <ul>{group.links.map(({ href, label }) => {
            const current = pathname === href;
            const inSection = href === organizationPath
              ? pathname?.startsWith(`${href}/projects/`)
              : href !== base && pathname?.startsWith(`${href}/`);
            return <li key={href}><Link href={href} prefetch={href === `${base}/platform` ? false : undefined}
              aria-current={current ? "page" : inSection ? "location" : undefined}
              onNavigate={event => {
                if (pathname !== href && !allowNavigation()) event.preventDefault();
                else setNavigationOpen(false);
              }} className="workspace-nav-link">{label}</Link></li>;
          })}</ul>
        </div>)}
      </nav>
    </aside>
    <div className="min-w-0">
      <header className="workspace-header">
        <label className="workspace-select-label">Organization
          <select name="organization" aria-label="Current organization" value={organization?.id ?? ""} onChange={(event) => switchOrganization(event.target.value)} disabled={!organizations.length || switching}>
            {!organization && <option value="">{loading ? "Loading organizations…" : discoveryError ? "Organizations unavailable" : organizations.length ? "Select an organization" : "No organizations"}</option>}
            {organizations.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.membership?.role ?? "unavailable"}</option>)}
          </select>
        </label>
        <div className="workspace-account">
          <div className="workspace-profile">
            <p className="flex flex-wrap items-baseline gap-x-2"><span className="font-semibold">{user.displayName}</span><span className="text-xs text-stone-600">{label}</span></p>
            <p className="text-sm text-stone-600" translate="no">{user.normalizedEmail}</p>
          </div>
          {organization?.membership && <NotificationInbox key={`${user.id}:${organization.id}`} organizationId={organization.id} />}
          <button type="button" onClick={logout} className="workspace-header-button">Sign out</button>
        </div>
        {error && <p role="alert" className="basis-full text-sm text-red-700">{error}</p>}
      </header>
      <main id="workspace-main" tabIndex={-1} className="workspace-main">{main}</main>
    </div>
  </div></LiveEvents>;
}

function AccessReconciliation({ organizationId, reconcile }: { organizationId: string; reconcile: () => void }) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  useLiveHint(useCallback(hint => {
    if (!organizationId || hint.organizationId !== organizationId) return;
    if (hint.type === "reconcile") reconcile();
    if (hint.type === "access.changed") {
      void withdrawAuditQueries(client, session, organizationId);
      const queryKey = [...workspaceKeys.administration(session, organizationId), "projects"];
      void client.cancelQueries({ queryKey }).then(() => client.resetQueries({ queryKey }));
    }
    if (hint.type === "teams.changed") void invalidateTeamQueries(client, session, organizationId);
  }, [client, organizationId, reconcile, session]));
  return null;
}
