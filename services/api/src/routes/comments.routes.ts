import { Router, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { Invalidation } from "../realtime/transport.js";
import { ProjectError } from "../projects/errors.js";
import { commentCursor, commentId, commentPage, commentScope, createComment, deleteComment,
  editComment, moderateComment } from "../comments/contract.js";
import { createCommentService, invalidCommentQuery } from "../comments/service.js";

// Mounted under the work router's session and CSRF middleware.
export function createCommentRoutes(db: PrismaClient, secret: string, publish?: (event: Invalidation) => void) {
  const router = Router({ mergeParams: true });
  const service = createCommentService(db, publish);
  const run = (handler: (req: Request, userId: string, requestId: string) => Promise<unknown>, status = 200): RequestHandler =>
    async (req, res, next) => {
      const requestId = String(res.getHeader("X-Request-Id"));
      res.set("Cache-Control", "no-store");
      try {
        res.status(status).json(await handler(req, res.locals.auth.identity.id, requestId));
      } catch (error) {
        if (!(error instanceof ProjectError)) return next(error);
        res.status(error.status).json({ error: { code: error.code, message: error.message, requestId } });
      }
    };
  const invalidBody = () => new ProjectError(400, "INVALID_BODY", "Request body is invalid.");
  function routeScope(req: Request) {
    const parsed = commentScope.safeParse(req.params);
    if (!parsed.success) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    return parsed.data;
  }
  function routeId(req: Request) {
    const parsed = commentId.safeParse(req.params.commentId);
    if (!parsed.success) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    return parsed.data;
  }

  router.get("/", run(async (req, userId) => {
    const scope = routeScope(req);
    const query = commentPage.safeParse(req.query);
    if (!query.success) throw invalidCommentQuery();
    const { limit, cursor } = query.data;
    const signature = commentCursor(secret, scope, limit);
    const after = cursor === undefined ? undefined : signature.decode(cursor);
    if (cursor !== undefined && !after) throw invalidCommentQuery();
    const rows = await service.list(userId, scope, after, limit);
    const data = rows.slice(0, limit);
    return { data, nextCursor: rows.length > limit ? signature.encode(data[limit - 1].id) : null };
  }));
  router.post("/", run(async (req, userId, requestId) => {
    const input = createComment.safeParse(req.body);
    if (!input.success) throw invalidBody();
    return { comment: await service.mutate(userId, routeScope(req), { kind: "created", ...input.data }, requestId) };
  }, 201));
  router.patch("/:commentId", run(async (req, userId, requestId) => {
    const input = editComment.safeParse(req.body);
    if (!input.success) throw invalidBody();
    return { comment: await service.mutate(userId, routeScope(req),
      { kind: "edited", id: routeId(req), ...input.data }, requestId) };
  }));
  router.delete("/:commentId", run(async (req, userId, requestId) => {
    const input = deleteComment.safeParse(req.body);
    if (!input.success) throw invalidBody();
    return { comment: await service.mutate(userId, routeScope(req),
      { kind: "deleted", id: routeId(req), ...input.data }, requestId) };
  }));
  router.post("/:commentId/moderation", run(async (req, userId, requestId) => {
    const input = moderateComment.safeParse(req.body);
    if (!input.success) throw invalidBody();
    return { comment: await service.mutate(userId, routeScope(req),
      { kind: "moderated", id: routeId(req), ...input.data }, requestId) };
  }));
  return router;
}
