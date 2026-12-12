"use client";

import { useRouter } from "next/navigation";
import { CreateOrganizationForm } from "../create-organization-form";
import { useWorkspace } from "../workspace-context";

export default function NewOrganizationPage() {
  const router = useRouter();
  const { selectOrganization } = useWorkspace();
  return <CreateOrganizationForm onCreated={id => {
    if (!selectOrganization(id)) return false;
    router.push(`/api/workspace/organizations/${id}`);
    return true;
  }} />;
}
