import { describe, expect, it, vi } from "vitest";
import { listTasks } from "../src/work/repository.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";

describe("work repository", () => {
  it("keeps task directory persistence tenant and project scoped with filters and bounded paging", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const db = { task: { findMany } } as unknown as PrismaClient;
    const select = { id: true } as const;
    await listTasks(db, {
      organizationId: "org-1", projectId: "project-1", after: "task-1", limit: 25,
      filters: { status: "TODO", overdue: true, assigneeId: "member-1" }, select,
    });
    const query = findMany.mock.calls[0]![0];
    expect(query.where).toMatchObject({
      organizationId: "org-1", projectId: "project-1", archivedAt: null,
      id: { gt: "task-1" }, status: "TODO", assigneeId: "member-1",
      completedAt: null,
    });
    expect(query.where.dueOn.lt).toBeInstanceOf(Date);
    expect(query).toMatchObject({ orderBy: { id: "asc" }, take: 26, select });
  });
});
