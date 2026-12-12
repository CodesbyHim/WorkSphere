import { TeamDirectory } from "../../../teams";

export default async function TeamsPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await params;
  return <TeamDirectory key={organizationId} organizationId={organizationId} />;
}
