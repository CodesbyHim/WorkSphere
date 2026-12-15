import { createHmac, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router, type Request, type RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { createSessionService } from "../identity/sessions.js";
import type { ApiEnvironment } from "../config/env.js";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { requireAuthentication } from "../middleware/authorization.js";
import { ProjectError } from "../projects/errors.js";
import { createAttachmentService } from "../attachments/service.js";
import { createObjectStorage, type ObjectStorage } from "../attachments/storage.js";
import { maxAttachmentBytes } from "../attachments/validate.js";

const scope = z.strictObject({ organizationId: z.uuid(), projectId: z.uuid(), taskId: z.uuid(), attachmentId: z.uuid().optional() });
const base = "/organizations/:organizationId/projects/:projectId/tasks/:taskId/attachments";
const cookie = (req: Request, name: string) => req.get("cookie")?.split(";").map(part => part.trim())
  .find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
function same(left: string, right: string) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAttachmentRoutes(prisma: PrismaClient, pool: Pool,
  sessions: ReturnType<typeof createSessionService>, auth: ApiEnvironment, integration: IntegrationEnvironment,
  storageOverride?: ObjectStorage) {
  const router = Router();
  const storage = storageOverride ?? createObjectStorage(integration);
  const service = createAttachmentService(prisma, pool, storage);
  const requireSession = requireAuthentication(sessions);
  let activeUploads = 0;
  const run = (handler: (req: Request, userId: string) => Promise<unknown>, status = 200): RequestHandler =>
    async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      try { res.status(status).json(await handler(req, res.locals.auth.identity.id)); }
      catch (error) {
        if (!(error instanceof ProjectError)) return next(error);
        res.status(error.status).json({ error: { code: error.code, message: error.message,
          requestId: res.getHeader("X-Request-Id") } });
      }
    };
  function parsed(req: Request) {
    const result = scope.safeParse(req.params);
    if (!result.success) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    return result.data;
  }
  const csrf: RequestHandler = (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const sessionId = (res.locals.auth as { sessionId: string }).sessionId;
    const proof = createHmac("sha256", Buffer.from(auth.AUTH_JWT_SECRET, "base64url"))
      .update(`csrf:${sessionId}`).digest("base64url");
    if (req.get("Origin") !== auth.AUTH_TRUSTED_ORIGIN || !same(proof, cookie(req, "ws_csrf")) ||
        !same(proof, req.get("X-CSRF-Token") ?? "")) {
      res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.",
        requestId: res.getHeader("X-Request-Id") } }); return;
    }
    next();
  };
  router.use(base, requireSession, csrf);
  router.get(base, run(async (req, userId) => {
    const ids = parsed(req);
    const query = z.strictObject({ cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).safeParse(req.query);
    if (!query.success) throw new ProjectError(400, "INVALID_QUERY", "Query parameters are invalid.");
    return service.list(userId, ids.organizationId, ids.projectId, ids.taskId, query.data.cursor, query.data.limit);
  }));
  router.get(`${base}/:attachmentId/download`, run(async (req, userId) => {
    const ids = parsed(req);
    return service.download(userId, ids.organizationId, ids.projectId, ids.taskId, ids.attachmentId!);
  }));
  router.delete(`${base}/:attachmentId`, run(async (req, userId) => {
    const ids = parsed(req);
    return service.remove(userId, ids.organizationId, ids.projectId, ids.taskId, ids.attachmentId!, String(req.res?.getHeader("X-Request-Id")));
  }));
  router.post(base, run(async (req, userId) => {
    const ids = parsed(req);
    await service.checkScope(userId, ids.organizationId, ids.projectId, ids.taskId, "write");
    service.ensureEnabled();
    if (!req.is("application/octet-stream")) throw new ProjectError(415, "UNSUPPORTED_BODY", "Binary upload required.");
    const filename = req.get("X-Attachment-Filename") ?? "";
    const contentType = req.get("X-Attachment-Media-Type") ?? "";
    if (!filename || filename.length > 512 || !contentType || contentType.length > 160) {
      throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment is invalid.");
    }
    const stated = req.get("Content-Length");
    if (stated && !/^\d+$/.test(stated)) throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment is invalid.");
    if (activeUploads >= integration.ATTACHMENT_UPLOAD_CONCURRENCY) throw new ProjectError(429, "UPLOAD_BUSY", "Upload capacity is busy.");
    activeUploads++;
    let directory: string | undefined;
    let size = 0, oversized = Boolean(stated && Number(stated) > maxAttachmentBytes);
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxAttachmentBytes) oversized = true;
      callback(null, oversized ? undefined : chunk);
    } });
    const timeout = AbortSignal.timeout(30_000);
    try {
      directory = await mkdtemp(join(tmpdir(), "worksphere-attachment-"));
      const path = join(directory, "payload");
      await pipeline(req, limit, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal: timeout });
      if (oversized) throw new ProjectError(413, "PAYLOAD_TOO_LARGE", "Attachment exceeds the upload limit.");
      if (size < 1) throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment is invalid.");
      return { attachment: await service.upload(userId, ids.organizationId, ids.projectId, ids.taskId, filename, contentType, path,
        String(req.res?.getHeader("X-Request-Id"))) };
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment could not be received.");
    } finally { activeUploads--; if (directory) await rm(directory, { recursive: true, force: true }); }
  }, 201));
  return router;
}
