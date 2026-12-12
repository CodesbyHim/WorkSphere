import type { Metadata } from "next";
import { InvitationContinuation } from "./invitation-continuation";

export const metadata: Metadata = { title: "Workspace invitation | WorkSphere", referrer: "no-referrer" };
export const dynamic = "force-dynamic";

export default function AcceptInvitationPage() {
  return <InvitationContinuation />;
}
