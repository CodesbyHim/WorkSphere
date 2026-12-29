import type { RequestHandler } from "express";

const methods = ["GET", "HEAD", "POST", "PATCH", "DELETE"];
const headers = ["Content-Type", "X-CSRF-Token", "X-Request-Id", "Idempotency-Key"];
const allowedHeaders = new Set(headers.map((header) => header.toLowerCase()));

export function browserCors(trustedOrigin: string): RequestHandler {
  return (req, res, next) => {
    const trusted = req.get("Origin") === trustedOrigin;
    res.vary("Origin");
    const method = req.get("Access-Control-Request-Method");
    if (req.method === "OPTIONS" && method) {
      res.vary("Access-Control-Request-Method");
      res.vary("Access-Control-Request-Headers");
      const requested = req.get("Access-Control-Request-Headers")?.split(",") ?? [];
      if (!trusted || !methods.includes(method)
        || !requested.every((header) => allowedHeaders.has(header.trim().toLowerCase()))) {
        res.status(403).json({ error: { code: "REQUEST_REJECTED", message: "Request rejected.",
          requestId: res.getHeader("X-Request-Id") } });
        return;
      }
      res.set("Access-Control-Allow-Methods", methods.join(", "));
      res.set("Access-Control-Allow-Headers", headers.join(", "));
    }
    if (trusted) {
      res.set("Access-Control-Allow-Origin", trustedOrigin);
      res.set("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS" && method) {
      res.status(204).end();
      return;
    }
    next();
  };
}
