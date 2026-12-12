import { OrganizationSettings } from "../../../organization-settings";

export default async function SettingsPage({ params }: { params: Promise<{ organizationId: string }> }) {
  return <OrganizationSettings organizationId={(await params).organizationId} />;
}
