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
    const access = async (projectId?: string) => {
      await sessions.authenticate(token);
      const member = await prisma.membership.findFirst({ where: { organizationId, userId: auth.identity.id,
        removedAt: null, organization: { archivedAt: null }, user: { disabledAt: null } }, select: { id: true } });
      if (!member) return false;
      if (!projectId) return true;
      return !!await prisma.project.findFirst({ where: { id: projectId, organizationId, archivedAt: null,
        memberships: { some: { organizationId, memberId: member.id, endedAt: null } } }, select: { id: true } });
    };
    const write = (data: string) => { if (closed) return; if (res.writableLength > 16_384 || !res.write(data)) close(); };
    const onMessage = (message: Invalidation) => {
      if (closed || message.organizationId !== organizationId) return;
      if (checking) {
        if (message.type === "access.changed") pendingAccess = message;
        if (message.type === "teams.changed") pendingTeams = message;
        return;
      }
      checking = true;
      void (async () => {
        try {
          const projectId = "projectId" in message ? message.projectId : undefined;
          if (!await access(projectId)) {
            if (message.type === "access.changed") {
              write(`event: invalidate\ndata: ${JSON.stringify(message)}\n\n`);
            }
            close();
            return;
          }
          if (message.type === "notifications.changed" && !await prisma.task.findFirst({ where: {
            organizationId, projectId: message.projectId, id: message.taskId, archivedAt: null }, select: { id: true } })) return;
          if (message.type === "notifications.changed") {
            const member = await prisma.membership.findFirst({ where: { organizationId, userId: auth.identity.id,
              removedAt: null }, select: { id: true } });
            if (member?.id !== message.recipientId) return;
          }
          if (message.type === "access.changed") {
            write(`event: invalidate\ndata: ${JSON.stringify(message)}\n\n`);
            close();
            return;
          }
          write(`event: invalidate\ndata: ${JSON.stringify(message)}\n\n`);
        } catch { close(); } finally {
          checking = false;
          const queued = pendingAccess ?? pendingTeams;
          pendingAccess = undefined;
          pendingTeams = undefined;
          if (queued) onMessage(queued);
        }
      })();
    };
    const unsubscribe = transport.subscribe(onMessage);
    const heartbeat = setInterval(() => write(": heartbeat\n\n"), config.SSE_HEARTBEAT_MS);
    const revalidate = setInterval(() => { void access().then(ok => { if (!ok) close(); }).catch(close); }, config.SSE_REVALIDATE_MS);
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
