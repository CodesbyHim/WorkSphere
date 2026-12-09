"use client";
import { NewProjectPage } from "../../../../workspace-ui";
import { use } from "react";
export default function NewProjectRoute({ params }: { params: Promise<{ organizationId: string }> }) { return <NewProjectPage organizationId={use(params).organizationId} />; }
