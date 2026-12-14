import { describe, expect, it } from "vitest";
import { parseInvalidation } from "./live-events";

const organizationId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const taskId = "00000000-0000-4000-8000-000000000003";
const recipientId = "00000000-0000-4000-8000-000000000004";

describe("SSE invalidation contract", () => {
  it("accepts each current version one hint shape", () => {
    expect(parseInvalidation({ version: 1, type: "tasks.changed", organizationId, projectId, taskId }, organizationId)?.type).toBe("tasks.changed");
    expect(parseInvalidation({ version: 1, type: "comments.changed", organizationId, projectId, taskId }, organizationId)?.type).toBe("comments.changed");
    expect(parseInvalidation({ version: 1, type: "milestones.changed", organizationId, projectId }, organizationId)?.type).toBe("milestones.changed");
    expect(parseInvalidation({ version: 1, type: "notifications.changed", organizationId, recipientId, projectId, taskId }, organizationId)?.type).toBe("notifications.changed");
    expect(parseInvalidation({ version: 1, type: "access.changed", organizationId }, organizationId)?.type).toBe("access.changed");
    expect(parseInvalidation({ version: 1, type: "teams.changed", organizationId }, organizationId)?.type).toBe("teams.changed");
  });
  it("rejects foreign, unsupported and malformed hints", () => {
    for (const value of [null, {}, { version: 2, type: "access.changed", organizationId },
      { version: 1, type: "access.changed", organizationId: projectId },
      { version: 1, type: "tasks.changed", organizationId, projectId, taskId: "bad" },
      { version: 1, type: "milestones.changed", organizationId, projectId, title: "unexpected" },
      { version: 1, type: "access.changed", organizationId, unexpected: true },
      { version: 1, type: "teams.changed", organizationId, teamId: projectId }]) {
      expect(parseInvalidation(value, organizationId)).toBeNull();
    }
  });
});
