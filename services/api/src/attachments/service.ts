import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrismaClient } from "../generated/prisma/client.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";
import type { ObjectStorage } from "./storage.js";
import { validateFile } from "./validate.js";

const unavailable = () => new ProjectError(503, "STORAGE_UNAVAILABLE", "Attachment storage is unavailable.");
export function createAttachmentService(prisma: PrismaClient, pool: Pool, storage: ObjectStorage | undefined) {
  const enabled = () => { if (!storage) throw unavailable(); return storage; };
  async function authorize(userId: string, organizationId: string, projectId: string, action: "read" | "write") {
    return authorizeProjectAccess(prisma, userId, organizationId, projectId, action);
  }
  return {
    ensureEnabled() { enabled(); },
    async checkScope(userId: string, organizationId: string, projectId: string, taskId: string, action: "read" | "write") {
      await authorize(userId, organizationId, projectId, action);
      const task = await prisma.task.findFirst({ where: { id: taskId, projectId, organizationId, archivedAt: null }, select: { id: true } });
      if (!task) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    },
    async list(userId: string, organizationId: string, projectId: string, taskId: string,
      cursor?: string, limit = 50) {
      enabled();
      await authorize(userId, organizationId, projectId, "read");
      const task = await prisma.task.findFirst({ where: { id: taskId, projectId, organizationId, archivedAt: null }, select: { id: true } });
      if (!task) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
      const rows = await prisma.taskAttachment.findMany({ where: { organizationId, projectId, taskId, state: "ready",
        ...(cursor ? { id: { gt: cursor } } : {}) }, orderBy: { id: "asc" }, take: limit + 1 });
      return { data: rows.slice(0, limit).map(row => ({ id: row.id, filename: row.filename, contentType: row.detectedMediaType,
        sizeBytes: Number(row.sizeBytes), createdAt: row.createdAt })),
      nextCursor: rows.length > limit ? rows[limit - 1].id : null };
    },
    async upload(userId: string, organizationId: string, projectId: string, taskId: string,
      filename: string, contentType: string, path: string, requestId = "attachment-service") {
      const backend = enabled();
      const { membership } = await authorize(userId, organizationId, projectId, "write");
      const task = await prisma.task.findFirst({ where: { id: taskId, projectId, organizationId, archivedAt: null }, select: { id: true } });
      if (!task) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
      let valid: Awaited<ReturnType<typeof validateFile>>;
      try { valid = await validateFile(path, filename, contentType); }
      catch { throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment is invalid."); }
      const id = randomUUID(), objectKey = `attachments/${organizationId}/${id}`;
      let committed = false;
      try {
        const result = await pool.query(`INSERT INTO task_attachments (id,organization_id,project_id,task_id,
          creator_membership_id,object_key,filename,declared_media_type,size_bytes,state,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',clock_timestamp()+interval '1 hour')
          RETURNING id`, [id, organizationId, projectId, taskId, membership.id, objectKey, valid.filename, contentType, valid.size]);
        if (!result.rowCount) throw unavailable();
        await backend.put(objectKey, path, valid);
        const actual = await backend.head(objectKey);
        if (!actual || actual.size !== valid.size || actual.checksum !== valid.checksum || actual.contentType !== valid.contentType) {
          await pool.query(`UPDATE task_attachments SET state='rejected',failure_code='object_mismatch',updated_at=clock_timestamp() WHERE id=$1`, [id]);
          await backend.delete(objectKey);
          throw new ProjectError(422, "ATTACHMENT_INVALID", "Uploaded object failed verification.");
        }
        await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM organizations WHERE id=${organizationId}::uuid FOR UPDATE`;
          const { membership: currentMember } = await authorizeProjectAccess(tx, userId, organizationId, projectId, "write");
          const currentTask = await tx.task.findFirst({ where: { id: taskId, organizationId, projectId, archivedAt: null }, select: { id: true } });
          if (!currentTask) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
          const accepted = await tx.taskAttachment.updateMany({ where: { id, organizationId, projectId, taskId, state: "pending" },
            data: { state: "ready", detectedMediaType: valid.contentType, sha256: valid.checksum, expiresAt: null } });
          if (accepted.count !== 1) throw unavailable();
          await tx.auditEvent.create({ data: { organizationId, actorKind: "member", actorMemberId: currentMember.id,
            requestId, action: "attachment.created", subjectType: "attachment", subjectKey: id,
            detail: { projectId, taskId } } });
        });
        committed = true;
        const response = await prisma.taskAttachment.findUniqueOrThrow({ where: { id } });
        return { id: response.id, filename: response.filename, contentType: response.detectedMediaType,
          sizeBytes: Number(response.sizeBytes), createdAt: response.createdAt };
      } catch (error) {
        if (!committed) await pool.query(`UPDATE task_attachments SET state='rejected',failure_code='upload_failed',updated_at=clock_timestamp()
          WHERE organization_id=$1 AND id=$2 AND state='pending'`, [organizationId, id]).catch(() => {});
        if (!committed) await backend.delete(objectKey).catch(() => {});
        if (error instanceof ProjectError) throw error;
        if (error instanceof Error && error.message.startsWith("attachment_")) throw new ProjectError(400, "INVALID_ATTACHMENT", "Attachment is invalid.");
        if (error instanceof Error && error.message === "OBJECT_STORAGE_FAILURE") throw unavailable();
        throw unavailable();
      }
    },
    async download(userId: string, organizationId: string, projectId: string, taskId: string, attachmentId: string) {
      const backend = enabled();
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM organizations WHERE id=${organizationId}::uuid FOR SHARE`;
        await authorizeProjectAccess(tx, userId, organizationId, projectId, "read");
        const row = await tx.taskAttachment.findFirst({ where: { id: attachmentId, organizationId, projectId, taskId,
          state: "ready", task: { archivedAt: null } } });
        if (!row) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
        try { return { url: await backend.signGet(row.objectKey, row.filename, row.detectedMediaType!), expiresInSeconds: 60 }; }
        catch { throw unavailable(); }
      });
    },
    async remove(userId: string, organizationId: string, projectId: string, taskId: string, attachmentId: string,
      requestId = "attachment-service") {
      enabled();
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM organizations WHERE id=${organizationId}::uuid FOR UPDATE`;
        const { membership } = await authorizeProjectAccess(tx, userId, organizationId, projectId, "write");
        const task = await tx.task.findFirst({ where: { id: taskId, organizationId, projectId, archivedAt: null }, select: { id: true } });
        if (!task) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
        const row = await tx.taskAttachment.findFirst({ where: { id: attachmentId, organizationId, projectId, taskId }, select: { state: true } });
        if (!row || !["ready", "deleting", "deleted"].includes(row.state)) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
        if (row.state === "ready") {
          await tx.taskAttachment.updateMany({ where: { id: attachmentId, organizationId, state: "ready" }, data: { state: "deleting" } });
          await tx.auditEvent.create({ data: { organizationId, actorKind: "member", actorMemberId: membership.id,
            requestId, action: "attachment.delete_requested", subjectType: "attachment", subjectKey: attachmentId,
            detail: { projectId, taskId } } });
        }
        if (row.state !== "deleted") await tx.$executeRaw`INSERT INTO outbox_events (organization_id,attachment_id,kind,payload)
          VALUES (${organizationId}::uuid,${attachmentId}::uuid,'attachment.delete_requested',
            jsonb_build_object('attachmentId',${attachmentId}::uuid::text))
          ON CONFLICT (organization_id,attachment_id,kind) DO NOTHING`;
        return { deleted: true };
      });
    },
  };
}
