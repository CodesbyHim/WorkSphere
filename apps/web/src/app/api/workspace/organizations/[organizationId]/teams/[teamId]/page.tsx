import { TeamDetails } from "../../../../teams";

export default async function TeamPage({ params }: { params: Promise<{ organizationId: string; teamId: string }> }) {
  const { organizationId, teamId } = await params;
  return <TeamDetails key={`${organizationId}:${teamId}`} organizationId={organizationId} teamId={teamId} />;
}
