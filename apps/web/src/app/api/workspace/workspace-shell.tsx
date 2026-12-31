"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, auth, type User } from "@/lib/auth-client";
import { BrandLockup } from "../../brand";
import { organizationRouteId, WorkspaceProvider, useWorkspace } from "./workspace-context";
import { invalidateWorkspaceQueries, invalidateTeamQueries, useWorkspaceQuerySession, WorkspaceQueryProvider, workspaceKeys, withdrawAuditQueries } from "./workspace-query";
import { LiveEvents, useLiveHint } from "./live-events";
import { NotificationInbox } from "./notification-inbox";
import { WorkspaceAvatar, WorkspaceIcon, type WorkspaceIconName } from "./workspace-primitives";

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
  const { organizations, organization, projects, loading, error: discoveryError, selectOrganization, refresh, reconcile } = useWorkspace();
  const pathname = usePathname();
  const router = useRouter();
  const [navigationOpen, setNavigationOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const [switching, startSwitch] = useTransition();
  useEffect(() => setNavigationOpen(false), [pathname]);
  useEffect(() => {
    if (navigationOpen) navigation.current?.querySelector("a")?.focus();
  }, [navigationOpen]);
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
  const groups: { label: string; links: { href: string; label: string; icon: WorkspaceIconName }[] }[] = [
    { label: "Work", links: [
      { href: base, label: "Workspace", icon: "home" },
      ...(role === "member" && !switching ? [{ href: `${organizationPath}/my-tasks`, label: "My tasks", icon: "check" }] as const : []),
      ...(role && !switching ? [
        { href: organizationPath, label: role === "owner" ? "Projects" : "Authorized projects", icon: "projects" },
        { href: `${organizationPath}/teams`, label: "Teams", icon: "people" },
      ] as const : []),
    ] },
    { label: "Administration", links: [
      ...(role === "owner" && !switching ? [
        { href: `${organizationPath}/project-administration`, label: "Project administration", icon: "settings" },
        { href: `${organizationPath}/settings`, label: "Organization management", icon: "building" },
        { href: `${organizationPath}/members`, label: "Members", icon: "people" },
        { href: `${organizationPath}/invitations`, label: "Invitations", icon: "mail" },
        { href: `${organizationPath}/audit`, label: "Audit history", icon: "history" },
      ] as const : []),
      ...(user.platformAdmin ? [{ href: `${base}/platform`, label: "Platform administration", icon: "shield" }] as const : []),
    ] },
    { label: "Account", links: [
      { href: accountPath, label: "Account settings", icon: "user" },
      { href: creationPath, label: "Create an organization", icon: "plus" },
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
  return <LiveEvents organizationId={organizationId} membershipId={organization?.membership?.id ?? ""} onAccess={refresh}><AccessReconciliation organizationId={organizationId} reconcile={reconcile} /><div key={workspaceKey} className="workspace-frame">
    <a href="#workspace-main" className="workspace-skip-link">Skip to main content</a>
    <header className="workspace-header">
      <button ref={menuButton} type="button" aria-controls="workspace-main-navigation" aria-expanded={navigationOpen}
        aria-label={navigationOpen ? "Close main navigation" : "Open main navigation"}
        onClick={() => setNavigationOpen(value => !value)} className="workspace-icon-button workspace-menu-button">
        <WorkspaceIcon name={navigationOpen ? "close" : "menu"} size={21} />
      </button>
      <label className="workspace-select-label">
        <span className="workspace-org-symbol"><WorkspaceIcon name="building" size={17} /></span>
        <select name="organization" aria-label="Current organization" value={organization?.id ?? ""} onChange={(event) => switchOrganization(event.target.value)} disabled={!organizations.length || switching}>
          {!organization && <option value="">{loading ? "Loading organizations…" : discoveryError ? "Organizations unavailable" : organizations.length ? "Select an organization" : "No organizations"}</option>}
          {organizations.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.membership?.role ?? "unavailable"}</option>)}
        </select>
        <WorkspaceIcon name="chevron" size={15} />
      </label>
      <div className="workspace-account">
        {organization?.membership && <NotificationInbox projects={projects} key={`${user.id}:${organization.id}`} organizationId={organization.id} />}
        <WorkspaceAccount user={user} role={label} accountPath={accountPath} logout={logout} onNavigate={allowNavigation} />
      </div>
      {error && <p role="alert" className="basis-full text-sm text-red-700">{error}</p>}
    </header>
    <aside className="workspace-rail" onKeyDown={event => {
      if (navigationOpen && event.key === "Escape") {
        event.preventDefault();
        setNavigationOpen(false);
        menuButton.current?.focus();
      }
    }}>
      <div className="workspace-rail-brand">
        <BrandLockup href={base} variant="light" onNavigate={event => {
          if (pathname !== base && !allowNavigation()) event.preventDefault();
          else setNavigationOpen(false);
        }} />
      </div>
      <nav ref={navigation} id="workspace-main-navigation" aria-label="Main navigation"
        className="workspace-navigation" data-open={navigationOpen}>
        {groups.filter(group => group.links.length).map(group => <div key={group.label} className="workspace-nav-group">
          <p>{group.label}</p>
          <ul>{group.links.map(({ href, label, icon }) => {
            const current = pathname === href;
            const inSection = href === organizationPath
              ? pathname?.startsWith(`${href}/projects/`)
              : href !== base && pathname?.startsWith(`${href}/`);
            return <li key={href}><Link href={href} prefetch={href === `${base}/platform` ? false : undefined}
              aria-current={current ? "page" : inSection ? "location" : undefined}
              onNavigate={event => {
                if (pathname !== href && !allowNavigation()) event.preventDefault();
                else setNavigationOpen(false);
              }} className="workspace-nav-link"><WorkspaceIcon name={icon} />{label}</Link></li>;
          })}</ul>
        </div>)}
      </nav>
    </aside>
    <main id="workspace-main" tabIndex={-1} className="workspace-main">{main}</main>
  </div></LiveEvents>;
}

function WorkspaceAccount({ user, role, accountPath, logout, onNavigate }: {
  user: User; role: string; accountPath: string; logout: () => void; onNavigate: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pathname = usePathname();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  return <div ref={container} className="workspace-account-menu" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (open && event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
  }}>
    <button type="button" ref={trigger} aria-label="Account menu" aria-expanded={open} aria-controls="workspace-account-actions"
      className="workspace-icon-button workspace-account-trigger" onClick={() => setOpen(value => !value)}>
      <WorkspaceAvatar name={user.displayName} />
      <span className="workspace-account-name">{user.displayName}</span>
      <WorkspaceIcon name="chevron" size={14} />
    </button>
    <div id="workspace-account-actions" hidden={!open} className="workspace-account-popover">
      <div className="workspace-account-identity">
        <WorkspaceAvatar name={user.displayName} />
        <div><p className="font-semibold">{user.displayName}</p><p translate="no">{user.normalizedEmail}</p><p>{role}</p></div>
      </div>
      <Link className="workspace-popover-action" href={accountPath} onNavigate={event => {
        if (pathname !== accountPath && !onNavigate()) event.preventDefault();
        else {
          setOpen(false);
          trigger.current?.focus();
        }
      }}><WorkspaceIcon name="user" />Account settings</Link>
      <button type="button" className="workspace-popover-action" onClick={() => { setOpen(false); logout(); }}>
        <WorkspaceIcon name="logout" />Sign out
      </button>
    </div>
  </div>;
}

function AccessReconciliation({ organizationId, reconcile }: { organizationId: string; reconcile: () => void }) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  useLiveHint(useCallback(hint => {
    if (!organizationId || hint.organizationId !== organizationId) return;
    const dashboardKey = [...workspaceKeys.organization(session, organizationId), "dashboard"];
    if (hint.type === "tasks.changed") void invalidateWorkspaceQueries(client, dashboardKey);
    if (hint.type === "reconcile") reconcile();
    if (hint.type === "access.changed") {
      void client.resetQueries({ queryKey: dashboardKey });
      void client.resetQueries({ queryKey: workspaceKeys.projects(session, organizationId) });
      void withdrawAuditQueries(client, session, organizationId);
      const queryKey = [...workspaceKeys.administration(session, organizationId), "projects"];
      void client.cancelQueries({ queryKey }).then(() => client.resetQueries({ queryKey }));
    }
    if (hint.type === "teams.changed") void invalidateTeamQueries(client, session, organizationId);
  }, [client, organizationId, reconcile, session]));
  return null;
}
