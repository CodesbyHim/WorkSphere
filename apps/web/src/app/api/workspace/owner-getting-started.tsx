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
  if (!data) return isError ? <div className="rounded-xl border p-4">
    <p role="alert">Could not load getting started steps.</p><button className="underline" onClick={() => void refetch()}>Try again</button>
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
  return <section className="rounded-2xl border border-stone-200 bg-white p-5 sm:p-6" aria-label="Getting started">
    <h2 className="text-lg font-semibold">Getting started</h2>
    <ul className="mt-3 space-y-2">{steps.map(({ label, done, href, help }) => <li key={label}>
      <span className="mr-2 text-sm text-stone-600">{done ? "Done" : "To do"}</span>
      {!done && href ? <Link className="font-medium text-teal-800 underline" href={href}>{label}</Link> : <span>{label}</span>}
      {!done && help && <p className="text-sm text-stone-600">{help}</p>}
    </li>)}</ul>
  </section>;
}
