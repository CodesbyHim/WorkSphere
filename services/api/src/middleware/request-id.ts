import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

const validRequestId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const requestId: RequestHandler = (req, res, next) => {
  // Verification routes handle user secrets. Keep their correlation IDs server-generated.
  const path = req.path.toLowerCase();
  const identityProof = path.startsWith("/api/v1/auth/account/email-verification") ||
    path.startsWith("/api/v1/auth/registration") || path.startsWith("/api/v1/auth/password-reset");
  const incomingId = identityProof ? undefined : req.get("X-Request-Id");
  const id = incomingId && validRequestId.test(incomingId) ? incomingId : randomUUID();

  res.setHeader("X-Request-Id", id);
  next();
};
