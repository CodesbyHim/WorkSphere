import { OrganizationInvitations } from "../../../organization-invitations";

export default async function InvitationsPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await params;
  return <OrganizationInvitations key={organizationId} organizationId={organizationId} />;
}
