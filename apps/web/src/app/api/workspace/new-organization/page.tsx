"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CreateOrganizationForm } from "../create-organization-form";
import { useWorkspace } from "../workspace-context";

export default function NewOrganizationPage() {
  const router = useRouter();
  const first = useSearchParams().get("first") === "1";
  const { selectOrganization, displayName, organizations, loading, error, refresh } = useWorkspace();
  if (first && loading) return <p role="status">Checking your organizations?</p>;
  if (first && error) return <div><p role="alert">{error}</p><button onClick={refresh}>Try again</button></div>;
  return <div className="space-y-4"><CreateOrganizationForm first={first} displayName={displayName} onCreated={id => {
    if (!selectOrganization(id)) return false;
    router.push(`/api/workspace/organizations/${id}`);
    return true;
  }} />
    {first && organizations.length > 0 && <Link className="text-teal-800 underline" href="/api/workspace">Open your current workspace</Link>}
  </div>;
}
