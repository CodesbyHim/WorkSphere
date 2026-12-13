import type { Request, Response } from "express";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { Invalidation, createInvalidationTransport } from "./transport.js";

type Transport = ReturnType<typeof createInvalidationTransport>;
type Session = ReturnType<typeof createSessionService>;
export function createStreams(prisma: PrismaClient, sessions: Session, config: ApiEnvironment, transport: Transport) {
  const streams = new Set<{ close: () => void; userId: string }>();
  const limits = { total: config.SSE_MAX_CONNECTIONS, user: config.SSE_MAX_CONNECTIONS_PER_USER };
  function open(req: Request, res: Response, organizationId: string) {
    const auth = res.locals.auth as { identity: { id: string }; sessionId: string };
    const token = req.get("cookie")?.split(";").map(part => part.trim())
      .find(part => part.startsWith("ws_access="))?.slice(10) ?? "";
    if (streams.size >= limits.total || [...streams].filter(stream => stream.userId === auth.identity.id).length >= limits.user) {
      res.status(429).set("Retry-After", "30").json({ error: { code: "RATE_LIMITED", message: "Too many streams.",
        requestId: res.getHeader("X-Request-Id") } }); return;
    }
    let closed = false;
    let checking = false;
    let pendingAccess: Invalidation | undefined;
    let pendingTeams: Invalidation | undefined;
    let pendingMilestones: Invalidation | undefined;
    const activeMembership = async () => {
      await sessions.authenticate(token);
      return prisma.membership.findFirst({ where: { organizationId, userId: auth.identity.id,
        removedAt: null, organization: { archivedAt: null }, user: { disabledAt: null } }, select: { id: true } });
    };
    const write = (data: string) => { if (closed) return; if (res.writableLength > 16_384 || !res.write(data)) close(); };
    const onMessage = (message: Invalidation) => {
      if (closed || message.organizationId !== organizationId) return;
      if (checking) {
        if (message.type === "access.changed") pendingAccess = message;
        if (message.type === "teams.changed") pendingTeams = message;
        if (message.type === "milestones.changed") pendingMilestones = message;
        return;
      }
      checking = true;
      void (async () => {
        try {
          const member = await activeMembership();
          if (!member) {
            if (message.type === "access.changed") {
              write(`event: invalidate\ndata: ${JSON.stringify(message)}\n\n`);
            }
            close();
            return;
          }
          if (message.type === "notifications.changed" && message.recipientId !== member.id) return;
          // A project the member cannot read is routine on an organization-wide stream.
          if ("projectId" in message && !await prisma.project.findFirst({
            where: { id: message.projectId, organizationId, archivedAt: null,
              memberships: { some: { organizationId, memberId: member.id, endedAt: null,
                member: { removedAt: null, user: { disabledAt: null } } } } },
            select: { id: true },
          })) return;
          if ((message.type === "notifications.changed" || message.type === "comments.changed") && !await prisma.task.findFirst({ where: {
            organizationId, projectId: message.projectId, id: message.taskId, archivedAt: null }, select: { id: true } })) return;
          write(`event: invalidate\ndata: ${JSON.stringify(message)}\n\n`);
        } catch { close(); } finally {
          checking = false;
          const queued = pendingAccess ?? pendingTeams ?? pendingMilestones;
          if (queued === pendingAccess) pendingAccess = undefined;
          else if (queued === pendingTeams) pendingTeams = undefined;
          else pendingMilestones = undefined;
          if (queued) onMessage(queued);
        }
      })();
    };
    const unsubscribe = transport.subscribe(onMessage);
    const heartbeat = setInterval(() => write(": heartbeat\n\n"), config.SSE_HEARTBEAT_MS);
    const revalidate = setInterval(() => { void activeMembership().then(member => { if (!member) close(); }).catch(close); }, config.SSE_REVALIDATE_MS);
    const entry = { userId: auth.identity.id, close };
    function close() { if (closed) return; closed = true; clearInterval(heartbeat); clearInterval(revalidate);
      unsubscribe(); streams.delete(entry); res.end(); }
    streams.add(entry);
    res.on("close", close);
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store",
      "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders();
    write(": connected\n\n");
  }
  return { open, close: () => { for (const stream of [...streams]) stream.close(); } };
}
