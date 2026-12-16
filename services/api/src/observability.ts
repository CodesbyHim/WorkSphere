import type { RequestHandler } from "express";

type Fields = Record<string, string | number | boolean | null | undefined>;
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);
const metricMethod = (method: string) => methods.has(method) ? method : "OTHER";

export function operationalLog(event: string, severity: "info" | "warn" | "error", fields: Fields = {},
  stream: NodeJS.WriteStream = process.stdout) {
  stream.write(`${JSON.stringify({
    timestamp: new Date().toISOString(), severity, service: "api", component: "operational",
    event, ...fields,
  })}\n`);
}

export const requestMetrics: RequestHandler = (req, res, next) => {
  const started = process.hrtime.bigint();
  res.once("finish", () => {
    const status = res.statusCode;
    const requestId = res.getHeader("X-Request-Id");
    const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    operationalLog("http.request", status >= 500 ? "error" : status >= 400 ? "warn" : "info", {
      component: "http", requestId: typeof requestId === "string" ? requestId : undefined, method: metricMethod(req.method),
      status, outcome: status >= 400 ? "failure" : "success", durationMs,
      metric: "http_requests_total", metricValue: 1, failureMetricValue: status >= 400 ? 1 : 0,
      latencyMetric: "http_request_duration_ms", errorCode: res.locals.errorCode,
    });
  });
  next();
};
