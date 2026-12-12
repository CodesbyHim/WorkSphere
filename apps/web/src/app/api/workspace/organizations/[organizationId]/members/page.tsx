import { OrganizationMembers } from "../../../organization-members";

export default async function MembersPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await params;
  return <OrganizationMembers key={organizationId} organizationId={organizationId} />;
}
