import type { Prisma, TaskStatus } from "../generated/prisma/client.js";

type Db = Prisma.TransactionClient;
export function grantedProjects(organizationId: string, memberId: string): Prisma.ProjectWhereInput {
  return { organizationId, archivedAt: null, memberships: { some: { organizationId, memberId, endedAt: null,
    member: { removedAt: null, user: { disabledAt: null }, organization: { archivedAt: null } } } } };
}

export function literalSearch(value: string) {
  return { contains: value.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const };
}

const taskFields = { id: true, title: true, projectId: true, project: { select: { title: true } },
  status: true, priority: true, dueOn: true } as const;

export function assignedRows(tx: Db, organizationId: string, memberId: string,
  page: { limit: number; search: string; status?: TaskStatus; after?: string }) {
  return tx.task.findMany({
    where: { organizationId, archivedAt: null, project: grantedProjects(organizationId, memberId),
      assigneeId: memberId, status: page.status, id: page.after ? { gt: page.after } : undefined,
      title: page.search ? literalSearch(page.search) : undefined },
    select: taskFields, take: page.limit + 1, orderBy: { id: "asc" },
  });
}

export async function dashboardSnapshot(tx: Db, organizationId: string, member: { id: string; role: string }) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const project = grantedProjects(organizationId, member.id);
  const where = { organizationId, project, archivedAt: null,
    assigneeId: member.role === "member" ? member.id : undefined };
  const projectCount = await tx.project.count({ where: project });
  const groups = await tx.task.groupBy({ by: ["status"], where, _count: true });
  const counts = new Map(groups.map(group => [group.status, group._count]));
  const completed = counts.get("DONE") ?? 0;
  const open = groups.reduce((total, group) => total + group._count, 0) - completed;
  const unfinished = { ...where, completedAt: null };
  const overdue = await tx.task.count({ where: { ...unfinished, dueOn: { lt: today } } });
  const deadlines = (dueOn: Prisma.DateTimeNullableFilter) => tx.task.findMany({
    where: { ...unfinished, dueOn }, select: taskFields, orderBy: [{ dueOn: "asc" }, { id: "asc" }], take: 5,
  });
  const pastDue = await deadlines({ lt: today });
  const upcoming = await deadlines({ gte: today });
  const projects = member.role === "member" ? [] : await tx.project.findMany({
    where: project, select: { id: true, title: true }, orderBy: [{ title: "asc" }, { id: "asc" }], take: 5,
  });
  const progress = projects.length ? await tx.task.groupBy({ by: ["projectId", "status"],
    where: { ...where, projectId: { in: projects.map(row => row.id) } }, _count: true }) : [];
  return { asOfDate: today.toISOString().slice(0, 10), projectCount, open, completed, overdue,
    inProgress: counts.get("IN_PROGRESS") ?? 0, pastDue, upcoming,
    projects: projects.map(row => {
      const statuses = progress.filter(group => group.projectId === row.id);
      return { ...row, total: statuses.reduce((total, group) => total + group._count, 0),
        completed: statuses.find(group => group.status === "DONE")?._count ?? 0 };
    }) };
}
