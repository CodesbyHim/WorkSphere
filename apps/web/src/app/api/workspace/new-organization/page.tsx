"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CreateOrganizationForm } from "../create-organization-form";
import { useWorkspace } from "../workspace-context";

export default function NewOrganizationPage() {
  const router = useRouter();
  const first = useSearchParams().get("first") === "1";
  const { selectOrganization, displayName, organizations, loading, error, refresh } = useWorkspace();
  if (first && loading) return <p role="status">Checking your organizations…</p>;
  if (first && error) return <div className="workspace-panel workspace-panel-message"><p role="alert">{error}</p><button type="button" className="workspace-header-button mt-3" onClick={refresh}>Try again</button></div>;
  return <div className="workspace-setup" data-first={first}>
    <div className="min-w-0 space-y-4"><CreateOrganizationForm first={first} displayName={displayName} onCreated={id => {
      if (!selectOrganization(id)) return false;
      router.push(`/api/workspace/organizations/${id}`);
      return true;
    }} />
      {first && organizations.length > 0 && <Link className="text-teal-800 underline" href="/api/workspace">Open your current workspace</Link>}
    </div>
    {first && <aside className="workspace-panel workspace-setup-next">
      <h2>After you create it</h2>
      <ol><li>Invite the people you work with.</li><li>Create a project and choose who can access it.</li><li>Assign a task to get work moving.</li></ol>
    </aside>}
  </div>;
}
