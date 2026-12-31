"use client";

import { WorkspaceAvatar, WorkspaceBadge, WorkspaceIcon } from "./workspace-primitives";

import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { adminButton, adminPanel, adminPrimary } from "./organization-admin";
import { CandidatePicker, RosterRemoval, TeamNameForm, useTeamChange } from "./team-actions";
import { TeamPages, useTeamPages } from "./team-pages";
import { teamDetail, teamDirectory, teamRoster, teamWorkspacePath, type RosterEntry, type Team } from "./team-queries";
import { useWorkspace } from "./workspace-context";
import { invalidateTeamQueries, isAccessError, useWorkspaceQuerySession } from "./workspace-query";

function useTeamWorkspace(organizationId: string) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const workspace = useWorkspace();
  const role = workspace.organization?.id === organizationId ? workspace.organization.membership?.role : undefined;
  const refreshTeams = useCallback(() => invalidateTeamQueries(client, session, organizationId), [client, organizationId, session]);
  return { session, role, refreshTeams, checkAccess: workspace.refresh };
}

function useReadDenial(error: unknown, checkAccess: () => void) {
  const denied = isAccessError(error);
  useEffect(() => { if (denied) checkAccess(); }, [checkAccess, denied]);
  return denied;
}

export function TeamDirectory({ organizationId }: { organizationId: string }) {
  const { session, role, refreshTeams, checkAccess } = useTeamWorkspace(organizationId);
  const pages = useTeamPages();
  const query = useQuery({ ...teamDirectory(session, organizationId, pages.filters), enabled: Boolean(role) });
  const denied = useReadDenial(query.error, checkAccess);
  return <section className={`${adminPanel} space-y-5`}>
    <h1 className="workspace-title">Teams</h1>
    {role === "owner" && !denied && <CreateTeam organizationId={organizationId} refresh={refreshTeams} checkAccess={checkAccess} />}
    {role && <TeamPages pages={pages} query={query} title="teams" searchLabel="Search team names" empty="There are no teams in this organization.">
      {rows => <ul className="workspace-admin-list">{rows.map(team => <li key={team.id}>
        <div className="workspace-row-identity min-w-0"><span className="workspace-project-symbol"><WorkspaceIcon name="people" /></span>
          <Link href={teamWorkspacePath(organizationId, team.id)} className="workspace-text-link font-semibold">{team.name}</Link></div>
        <span className="text-sm text-stone-700">{team.rosterCount} {team.rosterCount === 1 ? "member" : "members"}</span>
      </li>)}</ul>}
    </TeamPages>}
  </section>;
}

function CreateTeam({ organizationId, refresh, checkAccess }: {
  organizationId: string; refresh: () => Promise<unknown>; checkAccess: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  const actions = useTeamChange(refresh, checkAccess);
  return <>
    {status && <p role="status">{status}</p>}
    {open ? <TeamNameForm organizationId={organizationId} actions={actions} close={() => setOpen(false)}
      completed={message => { setOpen(false); setStatus(message); }} />
      : <button type="button" className={adminPrimary} disabled={actions.busy} onClick={() => {
        actions.clearError(); setStatus(""); setOpen(true);
      }}>Create team</button>}
  </>;
}

export function TeamDetails({ organizationId, teamId }: { organizationId: string; teamId: string }) {
  const { session, role, refreshTeams, checkAccess } = useTeamWorkspace(organizationId);
  const query = useQuery({ ...teamDetail(session, organizationId, teamId), enabled: Boolean(role) });
  const denied = useReadDenial(query.error, checkAccess);
  return <section className={`${adminPanel} space-y-5`}>
    <Link href={teamWorkspacePath(organizationId)} className="text-sm font-medium text-teal-800 underline">Back to teams</Link>
    {role && query.isPending && <p role="status">Loading team…</p>}
    {query.isError && <div className="space-y-2">
      <p role="alert">{denied ? "This team is no longer available." : "Could not load the team."}</p>
      {!denied && <button type="button" className={adminButton} onClick={() => void query.refetch()}>Try again</button>}
    </div>}
    {role && query.data && !denied && <Roster team={query.data} owner={role === "owner"}
      refresh={refreshTeams} checkAccess={checkAccess} />}
  </section>;
}

type TeamAction = { kind: "rename" | "add" } | { kind: "remove"; row: RosterEntry; trigger: HTMLButtonElement };

function Roster({ team, owner, refresh, checkAccess }: {
  team: Team; owner: boolean; refresh: () => Promise<unknown>; checkAccess: () => void;
}) {
  const session = useWorkspaceQuerySession();
  const pages = useTeamPages();
  const query = useQuery(teamRoster(session, team.organizationId, team.id, pages.filters));
  const denied = useReadDenial(query.error, checkAccess);
  return <RosterContent key={owner && !denied ? "owner" : "reader"} team={team} pages={pages} query={query}
    canManage={owner && !denied} refresh={refresh} checkAccess={checkAccess} />;
}

function RosterContent({ team, pages, query, canManage, refresh, checkAccess }: {
  team: Team; pages: ReturnType<typeof useTeamPages>; query: UseQueryResult<{
    data: RosterEntry[]; nextCursor: string | null;
  }>; canManage: boolean; refresh: () => Promise<unknown>; checkAccess: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [action, setAction] = useState<TeamAction | null>(null);
  const [status, setStatus] = useState("");
  const actions = useTeamChange(refresh, checkAccess);
  function begin(next: TeamAction) {
    actions.clearError();
    setStatus("");
    setAction(next);
  }
  function close() {
    if (action?.kind === "remove") {
      const { trigger } = action;
      requestAnimationFrame(() => { if (trigger.isConnected) trigger.focus(); });
    }
    setAction(null);
  }
  function completed(message: string) {
    setAction(null);
    setStatus(message);
    requestAnimationFrame(() => heading.current?.focus());
  }
  return <>
    <h1 ref={heading} tabIndex={-1} className="workspace-title [overflow-wrap:anywhere]">{team.name}</h1>
    <p>{team.rosterCount} {team.rosterCount === 1 ? "member" : "members"}</p>
    {status && <p role="status">{status}</p>}
    {canManage && !action && <div className="flex flex-wrap gap-2">
      <button type="button" className={adminButton} disabled={actions.busy} onClick={() => begin({ kind: "rename" })}>Rename team</button>
      <button type="button" className={adminPrimary} disabled={actions.busy} onClick={() => begin({ kind: "add" })}>Add team member</button>
    </div>}
    {canManage && action?.kind === "rename" && <TeamNameForm organizationId={team.organizationId} team={team}
      actions={actions} close={close} completed={completed} />}
    {canManage && action?.kind === "add" && <CandidatePicker organizationId={team.organizationId} teamId={team.id}
      actions={actions} close={close} completed={completed} checkAccess={checkAccess} />}
    <h2 className="workspace-section-title" id="team-roster">Team roster</h2>
    <TeamPages pages={pages} query={query} title="roster members" searchLabel="Search roster members" empty="This team has no members.">
      {rows => <ul aria-labelledby="team-roster" className="workspace-admin-list">{rows.map(row => {
        const name = row.member.user.displayName;
        return <li key={row.memberId}>
          <div className="workspace-row-identity min-w-0"><WorkspaceAvatar name={name} />
            <div className="min-w-0"><p className="font-medium">{name}</p>
              <p className="flex flex-wrap items-center gap-1.5 text-sm text-stone-700"><span className="capitalize">{row.member.role}</span>
                <WorkspaceBadge tone={row.member.enabled ? "success" : "neutral"}>{row.member.enabled ? "Enabled" : "Disabled"}</WorkspaceBadge>
                <time dateTime={row.joinedAt}>Joined {new Date(row.joinedAt).toLocaleDateString()}</time></p></div>
          </div>
          {canManage && <button type="button" className="workspace-text-button workspace-danger disabled:opacity-50" aria-label={`Remove ${name}`} disabled={actions.busy || Boolean(action)}
            onClick={event => begin({ kind: "remove", row, trigger: event.currentTarget })}>Remove</button>}
        </li>;
      })}</ul>}
    </TeamPages>
    {canManage && action?.kind === "remove" && <RosterRemoval team={team} row={action.row} actions={actions}
      close={close} completed={completed} />}
  </>;
}
