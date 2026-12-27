import type { Prisma, PrismaClient, TaskPriority, TaskStatus } from "../generated/prisma/client.js";
type Db = PrismaClient | Prisma.TransactionClient;
export type TaskFilters = {
    status?: TaskStatus;
    priority?: TaskPriority;
    assigneeId?: string | null;
    milestoneId?: string | null;
    overdue?: boolean;
    parentId?: string | null;
};
/** Persistence for the already-authorized task directory. */
export function listTasks(db: PrismaClient | Prisma.TransactionClient, input: {
    organizationId: string;
    projectId: string;
    after?: string;
    limit: number;
    filters: TaskFilters;
    select: Prisma.TaskSelect;
}) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const where: Prisma.TaskWhereInput = {
        organizationId: input.organizationId,
        projectId: input.projectId,
        archivedAt: null,
        id: input.after ? { gt: input.after } : undefined,
        status: input.filters.status,
        priority: input.filters.priority,
        assigneeId: input.filters.assigneeId,
        milestoneId: input.filters.milestoneId,
        parentId: input.filters.parentId,
        ...(input.filters.overdue === true
            ? { dueOn: { lt: today }, completedAt: null }
            : input.filters.overdue === false
                ? { OR: [{ dueOn: null }, { dueOn: { gte: today } }, { completedAt: { not: null } }] }
                : {}),
    };
    return db.task.findMany({ where, orderBy: { id: "asc" }, take: input.limit + 1, select: input.select });
}
export const taskFields = { id: true, organizationId: true, projectId: true, title: true, description: true, status: true, priority: true, version: true, dueOn: true, completedAt: true, parentId: true, milestoneId: true, assigneeId: true, createdAt: true, updatedAt: true } as const;
export const taskSummary = { ...taskFields, assignee: { select: { member: { select: {
                    user: { select: { displayName: true } },
                } } } } } as const;
export const milestoneFields = { id: true, organizationId: true, projectId: true, title: true, dueOn: true, archivedAt: true } as const;
export function findScopedTask(db: Db, org: string, project: string, id: string) { return db.task.findFirst({ where: { organizationId: org, projectId: project, id, archivedAt: null }, select: taskSummary }); }
export function findScopedTaskId(db: Db, org: string, project: string, id: string) { return db.task.findFirst({ where: { organizationId: org, projectId: project, id, archivedAt: null }, select: { id: true } }); }
export function milestoneDirectory(db: Db, org: string, p: {
    id: string;
}, after: string | undefined, limit: number) {
    return db.milestone.findMany({
        where: { organizationId: org, projectId: p.id, archivedAt: null, id: after ? { gt: after } : undefined },
        orderBy: { id: "asc" }, take: limit + 1, select: milestoneFields,
    });
}
export function findScopedMilestone(db: Db, org: string, p: {
    id: string;
}, id: string) {
    return db.milestone.findFirst({
        where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: milestoneFields,
    });
}
export function findScopedMilestoneId(db: Db, org: string, p: {
    id: string;
}, id: string) {
    return db.milestone.findFirst({
        where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: { id: true },
    });
}
export function findProjectTask(db: Db, org: string, p: {
    id: string;
}, id: string) {
    return db.task.findFirst({
        where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: taskSummary,
    });
}
export function requireScopedTask(db: Db, org: string, project: string, id: string) { return db.task.findFirstOrThrow({ where: { organizationId: org, projectId: project, id, archivedAt: null }, select: taskSummary }); }

export function findScopedTaskParent(tx: Prisma.TransactionClient, organizationId: string, projectId: string, id: string) {
    return tx.task.findFirst({
        where: { organizationId, projectId, id, archivedAt: null }, select: { id: true, parentId: true },
    });
}

export function findEligibleTaskAssignee(tx: Prisma.TransactionClient, organizationId: string, projectId: string, memberId: string) {
    return tx.projectMembership.findFirst({
        where: { organizationId, projectId, memberId, endedAt: null,
            member: { removedAt: null, role: { in: ["owner", "manager", "member"] }, user: { disabledAt: null } } },
        select: { memberId: true },
    });
}

export async function taskCreationTime(tx: Prisma.TransactionClient) {
    const [row] = await tx.$queryRaw<{ instant: Date }[]>`SELECT clock_timestamp() AS instant`;
    return row.instant;
}

type TaskInsert = Pick<Prisma.TaskUncheckedCreateInput,
    "organizationId" | "projectId" | "title" | "description" | "status" | "priority" | "dueOn" |
    "milestoneId" | "assigneeId" | "parentId" | "createdAt" | "updatedAt" | "completedAt">;

export function insertTask(tx: Prisma.TransactionClient, data: TaskInsert) {
    return tx.task.create({ data, select: taskSummary });
}

type TaskActivityInsert = Pick<Prisma.ActivityUncheckedCreateInput,
    "organizationId" | "projectId" | "taskId" | "actorKind" | "actorMemberId" | "kind" | "acceptedVersion" | "delta">;

export function insertTaskActivity(tx: Prisma.TransactionClient, data: TaskActivityInsert) {
    return tx.activity.create({ data });
}

export function findOpenAssignedTasks(tx: Prisma.TransactionClient, organizationId: string, projectId: string, assigneeId: string) {
    return tx.task.findMany({
        where: { organizationId, projectId, assigneeId, completedAt: null, archivedAt: null }, select: { id: true, version: true },
    });
}

// Called for a task selected by findOpenAssignedTasks while holding the organization lock.
export function clearTaskAssignment(tx: Prisma.TransactionClient, id: string, version: number, updatedAt: Date) {
    return tx.task.update({ where: { id }, data: { assigneeId: null, version, updatedAt } });
}

export function findAssigneeWorkflowRule(tx: Prisma.TransactionClient, organizationId: string, projectId: string,
    fromStatus: TaskStatus, toStatus: TaskStatus) {
    return tx.workflowRule.findFirst({
        where: { organizationId, projectId, fromStatus, toStatus, enabled: true, recipientPolicy: "assignee" },
        select: { id: true },
    });
}

export function insertMilestone(tx: Db, organizationId: string, projectId: string, title: string, dueOn: Date | null) {
    return tx.milestone.create({ data: { organizationId, projectId, title, dueOn }, select: milestoneFields });
}
// Called only after the service has found this row within its locked tenant/project scope.
export function updateMilestoneRow(tx: Db, id: string, changes: {
    title?: string;
    dueOn?: Date | null;
}) {
    return tx.milestone.update({ where: { id }, data: changes, select: milestoneFields });
}
export function compareAndUpdateTask(tx: Db, organizationId: string, projectId: string, id: string, expectedVersion: number, data: {
    title?: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    dueOn?: Date | null;
    milestoneId?: string | null;
    assigneeId?: string | null;
    completedAt?: Date | null;
}) {
    return tx.task.updateMany({ where: { organizationId, projectId, id, archivedAt: null, version: expectedVersion },
        data: { ...data, version: { increment: 1 }, updatedAt: new Date() } });
}
