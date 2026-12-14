"use client";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { ApiError, apiRequest } from "@/lib/auth-client";
import type { WorkspaceRole } from "./workspace-context";
import { isAccessError, reconcileWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import { useLiveHint } from "./live-events";
import { Notice } from "./workspace-notice";

const actions = ["organization.created", "organization.updated", "organization.ownership_transferred", "membership.role_changed", "membership.removed", "membership.resource_access_ended", "invitation.created", "invitation.accepted", "invitation.revoked", "team.created", "team.updated", "team.member_enrolled", "team.member_removed", "project.created", "project.updated", "project.archived", "project.access_granted", "project.access_revoked", "workflow_rule.created", "workflow_rule.updated", "task_comment.created", "task_comment.edited", "task_comment.deleted", "task_comment.moderated", "milestone.created", "milestone.updated"] as const;
type Action = typeof actions[number];
type Event = { id: string; action: Action | "unknown"; occurredAt: string; actor: {kind:"member"|"system"|"unavailable";displayName:string;memberId?:string}|null; subject:{type:string;id:string}|null; details:{acceptedVersion?:number;changedFields?:string[];previousRole?:string;role?:string;endedProjectGrants?:number;removedTeamMemberships?:number} };
type Page = { data: Event[]; nextCursor: string|null };
const limit = 50;
const descriptions: Record<Action,string> = {
  "organization.created":"Organization created", "organization.updated":"Organization settings updated", "organization.ownership_transferred":"Organization ownership transferred",
  "membership.role_changed":"Organization role changed", "membership.removed":"Organization member removed", "membership.resource_access_ended":"Member access ended",
  "invitation.created":"Invitation created", "invitation.accepted":"Invitation accepted", "invitation.revoked":"Invitation revoked",
  "team.created":"Team created", "team.updated":"Team updated", "team.member_enrolled":"Member added to a team", "team.member_removed":"Member removed from a team",
  "project.created":"Project created", "project.updated":"Project settings updated", "project.archived":"Project archived", "project.access_granted":"Project access granted", "project.access_revoked":"Project access revoked",
  "workflow_rule.created":"Workflow rule created", "workflow_rule.updated":"Workflow rule updated", "task_comment.created":"Task comment added", "task_comment.edited":"Task comment edited", "task_comment.deleted":"Task comment deleted", "task_comment.moderated":"Task comment moderated",
  "milestone.created":"Milestone created", "milestone.updated":"Milestone updated",
};
const subjectNames:Record<string,string>={organization:"Organization",membership:"Membership",invitation:"Invitation",team:"Team",team_membership:"Team membership",project:"Project",project_membership:"Project access",workflow_rule:"Workflow rule",task_comment:"Task comment",milestone:"Milestone"};
export function describeAuditAction(action: Event["action"]) { return action === "unknown" ? "Other organization event" : descriptions[action] ?? "Other organization event"; }
function auditError(error:unknown) { if(error instanceof ApiError && error.status===400)return "This audit page expired. Restart the history to continue."; return "Audit history is temporarily unavailable. Please try again."; }

export function AuditHistory({organizationId, projectId, role, organizationName, projectName}:{organizationId:string;projectId?:string;role:WorkspaceRole|null;organizationName:string;projectName?:string}) {
  const session=useWorkspaceQuerySession(); const client=useQueryClient(); const [action,setAction]=useState(""); const [loadMoreError,setLoadMoreError]=useState("");
  const allowed=projectId ? role==="owner"||role==="auditor" : role==="owner";
  const collection=projectId?"project":"organization";
  const queryKey=projectId?workspaceKeys.auditProject(session,organizationId,projectId,action,limit):workspaceKeys.auditOrganization(session,organizationId,action,limit);
  const base=projectId?`organizations/${organizationId}/projects/${projectId}/audit-events`:`organizations/${organizationId}/audit-events`;
  const query=useInfiniteQuery({queryKey,enabled:allowed,initialPageParam:null as string|null,getNextPageParam:(last:Page)=>last.nextCursor||undefined,
    queryFn:({pageParam,signal})=>{const params=new URLSearchParams({limit:String(limit)});if(action)params.set("action",action);if(pageParam)params.set("cursor",pageParam);return apiRequest<Page>(`${base}?${params}`,"GET",undefined,{signal});},retry:false,gcTime:0});
  useLiveHint(useCallback(hint=>{
    if(hint.organizationId!==organizationId)return;
    if((hint.type==="comments.changed"||hint.type==="milestones.changed")&&(!projectId||hint.projectId===projectId))void reconcileWorkspaceQueries(client,[...workspaceKeys.organization(session,organizationId),"audit"]);
  },[client,organizationId,projectId,session]));
  const rows=useMemo(()=>{const map=new Map<string,Event>();for(const page of query.data?.pages??[])for(const event of page.data)map.set(event.id,event);return [...map.values()];},[query.data]);
  if(!allowed || isAccessError(query.error)) return <section role="alert"><h1 className="text-2xl font-semibold">Audit history unavailable</h1><p className="mt-2">You do not have access to this audit history.</p></section>;
  async function loadMore(){if(query.isFetchingNextPage||!query.hasNextPage)return;setLoadMoreError("");try{await query.fetchNextPage({throwOnError:true});}catch(error){if(error instanceof ApiError&&error.status===400){await client.resetQueries({queryKey,exact:true});}else setLoadMoreError("Could not load more events. Your loaded history is still available.");}}
  return <div className="min-w-0 space-y-5">
    <a className="text-sm text-teal-900 underline" href={projectId?`/api/workspace/organizations/${organizationId}/projects/${projectId}`:`/api/workspace/organizations/${organizationId}`}>← Back to {projectId?"project":"organization"}</a>
    <header><p className="text-sm font-medium uppercase tracking-wide text-teal-800">{projectId?"Project audit history":"Organization audit history"}</p><h1 className="mt-1 break-words text-2xl font-semibold">{projectId?projectName:organizationName}</h1><p className="mt-2 text-sm text-stone-600">Read-only history. New events may appear between pages; this feed is not an immutable snapshot.</p></header>
    <section className="rounded-2xl border border-stone-200 bg-white p-4 sm:p-6" aria-label="Audit history controls">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"><label className="min-w-0 text-sm font-medium">Event type<select aria-label="Filter by event type" value={action} onChange={e=>setAction(e.target.value)} className="mt-1 block w-full max-w-full rounded-lg border border-stone-300 bg-white px-3 py-2"> <option value="">All event types</option>{actions.map(item=><option key={item} value={item}>{descriptions[item]}</option>)}</select></label><button type="button" onClick={()=>void query.refetch()} disabled={query.isFetching} className="rounded-lg border border-stone-300 px-4 py-2 font-medium disabled:opacity-60">{query.isFetching&&!query.isFetchingNextPage?"Refreshing…":"Refresh history"}</button></div>
      {query.isPending&&<p role="status" className="mt-5">Loading audit history…</p>}
      {query.isError&&<div className="mt-5"><Notice error>{auditError(query.error)}</Notice><button type="button" onClick={()=>void query.refetch()} className="mt-3 rounded-lg border px-4 py-2">Retry</button></div>}
      {loadMoreError&&<div className="mt-5"><Notice error>{loadMoreError}</Notice><button type="button" onClick={()=>void loadMore()} className="mt-3 rounded-lg border px-4 py-2">Retry loading more</button></div>}
      {query.isSuccess&&!rows.length&&<p className="mt-5 rounded-lg bg-stone-50 p-4 text-stone-700">{action?"No events match this filter.":"No audit events are available yet."}</p>}
      {rows.length>0&&<ol className="mt-5 divide-y divide-stone-200">{rows.map(event=><li key={event.id} className="min-w-0 py-4 first:pt-0 last:pb-0"><div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:justify-between"><h2 className="break-words font-semibold">{describeAuditAction(event.action)}</h2><time className="shrink-0 text-sm text-stone-600" dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString()}</time></div><p className="mt-1 break-words text-sm text-stone-700">{event.actor?.displayName??"Unavailable actor"} · {subjectNames[event.subject?.type??""]??"Historical reference"}{event.subject?<> <span className="break-all text-stone-500">({event.subject.id})</span></>:null}</p>
        {event.action==="membership.role_changed"&&event.details.previousRole&&event.details.role&&<p className="mt-1 text-sm text-stone-600">Role: {event.details.previousRole} → {event.details.role}</p>}
        {event.action==="membership.resource_access_ended"&&<p className="mt-1 text-sm text-stone-600">{event.details.endedProjectGrants??0} project grants and {event.details.removedTeamMemberships??0} team memberships ended</p>}
        {event.action==="task_comment.created"||event.action==="task_comment.edited"||event.action==="task_comment.deleted"||event.action==="task_comment.moderated"?<p className="mt-1 text-sm text-stone-600">Accepted version {event.details.acceptedVersion??"unavailable"}</p>:null}
        {event.action==="milestone.updated"&&event.details.changedFields?.length?<p className="mt-1 text-sm text-stone-600">Updated fields: {event.details.changedFields.join(", ")}</p>:null}</li>)}</ol>}
      {query.hasNextPage&&<button type="button" onClick={()=>void loadMore()} disabled={query.isFetchingNextPage} className="mt-5 w-full rounded-lg border border-stone-300 px-4 py-3 font-medium disabled:opacity-60">{query.isFetchingNextPage?"Loading more…":"Load more events"}</button>}
    </section><p className="text-xs text-stone-500">Showing {collection} audit events returned for this scope. Historical references do not link to resource content.</p>
  </div>;
}
