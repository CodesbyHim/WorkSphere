import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

const validRequestId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const requestId: RequestHandler = (req, res, next) => {
  // Verification routes handle user secrets. Keep their correlation IDs server-generated.
  const verification = req.path.toLowerCase().startsWith("/api/v1/auth/account/email-verification");
  const incomingId = verification ? undefined : req.get("X-Request-Id");
  const id = incomingId && validRequestId.test(incomingId) ? incomingId : randomUUID();

  res.setHeader("X-Request-Id", id);
  next();
};
