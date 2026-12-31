"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback } from "react";
import { apiRequest } from "@/lib/auth-client";
import { useLiveHint } from "./live-events";
import { useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

type Onboarding = {
  invited: boolean;
  teammateJoined: boolean;
  projectCreated: boolean;
  teammateGranted: boolean;
  taskAssigned: boolean;
  projectId: string | null;
};

export function OwnerGettingStarted({ organizationId }: { organizationId: string }) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const key = [...workspaceKeys.organization(session, organizationId), "onboarding"];
  const { data, isError, refetch } = useQuery({
    queryKey: key, staleTime: 0,
    queryFn: async ({ signal }) => (await apiRequest<{ onboarding: Onboarding }>(
      `organizations/${organizationId}/onboarding`, "GET", undefined, { signal })).onboarding,
  });
  useLiveHint(useCallback(hint => {
    if (hint.organizationId === organizationId && ["reconcile", "access.changed", "tasks.changed", "projects.changed"].includes(hint.type)) {
      void client.invalidateQueries({ queryKey: [...workspaceKeys.organization(session, organizationId), "onboarding"] });
    }
  }, [client, organizationId, session]));
  if (!data) return isError ? <div className="workspace-panel workspace-panel-message">
    <p role="alert">Could not load getting started steps.</p><button type="button" className="workspace-header-button mt-3" onClick={() => void refetch()}>Try again</button>
  </div> : null;
  if (data.invited && data.projectCreated && data.teammateGranted && data.taskAssigned) return null;
  const base = `/api/workspace/organizations/${organizationId}`;
  const project = data.projectId && `${base}/projects/${data.projectId}`;
  const steps = [
    { label: "Create the organization", done: true },
    { label: "Invite team members", done: data.invited, href: `${base}/invitations` },
    { label: "Create the first project", done: data.projectCreated, href: `${base}/projects/new` },
    { label: "Grant project access", done: data.teammateGranted, href: project ? `${project}#project-access` : `${base}/project-administration`,
      help: !data.teammateJoined ? "Project access can be granted after the teammate joins." : undefined },
    { label: "Create and assign a task", done: data.taskAssigned, href: project ? `${project}/tasks/new` : `${base}/project-administration` },
  ];
  const completed = steps.filter(step => step.done).length;
  const next = steps.find(step => !step.done);
  return <section className="workspace-panel" aria-labelledby="workspace-onboarding-heading">
    <div className="workspace-panel-heading">
      <div><h2 id="workspace-onboarding-heading">Getting started</h2><p>{completed} of {steps.length} steps complete</p></div>
      <progress className="workspace-progress" aria-label="Getting started progress" value={completed} max={steps.length} />
    </div>
    <ol className="workspace-steps">{steps.map(({ label, done, href, help }) => <li key={label} data-next={label === next?.label}>
      <div className="min-w-0">
        {!done && href ? <Link className="font-medium text-teal-800 underline underline-offset-4 hover:text-teal-950" href={href}>{label}</Link> : <span className="font-medium">{label}</span>}
        {!done && help && <p className="mt-1 text-sm text-stone-600">{help}</p>}
      </div>
      <span className="workspace-step-status" data-complete={done}>{done ? "Done" : label === next?.label ? "Next up" : "To do"}</span>
    </li>)}</ol>
  </section>;
}
