import type { ErrorRequestHandler } from "express";

const invalidBody = {
  status: 400,
  code: "INVALID_BODY",
  message: "Request body is invalid.",
};

const unsupportedBody = {
  status: 415,
  code: "UNSUPPORTED_BODY",
  message: "Request body encoding is unsupported.",
};

const errors = new Map([
  ["entity.parse.failed", {
    status: 400,
    code: "INVALID_JSON",
    message: "Request body must contain valid JSON.",
  }],
  ["request.size.invalid", invalidBody],
  ["request.aborted", invalidBody],
  ["entity.too.large", {
    status: 413,
    code: "PAYLOAD_TOO_LARGE",
    message: "Request body exceeds the 100 KB limit.",
  }],
  ["charset.unsupported", unsupportedBody],
  ["encoding.unsupported", unsupportedBody],
  ["route.not-found", { status: 404, code: "NOT_FOUND", message: "Route not found." }],
  ["api.not-ready", { status: 503, code: "NOT_READY", message: "API is not ready." }],
]);

const internalError = {
  status: 500,
  code: "INTERNAL_ERROR",
  message: "An unexpected error occurred.",
};

export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    next(new Error("Response could not be completed."));
    return;
  }

  const type = typeof error === "object" && error && "type" in error ? error.type : undefined;
  const details = type === "entity.too.large" && req.path.startsWith("/api/v1/webhooks/resend")
    ? { status: 413, code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds the 32 KB limit." }
    : type === "entity.too.large" && ["/api/v1/auth/account/email-verification", "/api/v1/auth/registration", "/api/v1/auth/password-reset"]
      .some(path => req.path.toLowerCase().startsWith(path))
      ? { status: 413, code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds the 4 KB limit." }
    : (typeof type === "string" ? errors.get(type) : undefined) ?? internalError;

  res.locals.errorCode = details.code;

  res.status(details.status).json({
    dependencies: details.code === "NOT_READY" ? res.locals.dependencies : undefined,
    error: {
      code: details.code,
      message: details.message,
      requestId: res.getHeader("X-Request-Id"),
    },
  });
};
