import type { EmailProvider } from "./provider.js";

export function createResendProvider(apiKey: string, timeoutMs: number, request: typeof fetch = fetch): EmailProvider {
  return { async send(message) {
    try {
      const response = await request("https://api.resend.com/emails", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": message.idempotencyKey },
        body: JSON.stringify({ from: message.from, to: [message.to], subject: message.subject, text: message.text, html: message.html }),
      });
      if (response.status === 429 || response.status >= 500) {
        const raw = response.headers.get("retry-after");
        const delay = raw && /^\d+$/.test(raw) ? Number(raw) * 1000 : raw ? Date.parse(raw) - Date.now() : NaN;
        await response.body?.cancel();
        return { state: "retry", code: response.status === 429 ? "provider_rate_limited" : "provider_unavailable",
          ...(Number.isFinite(delay) && delay > 0 ? { retryAfterMs: delay } : {}) };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { state: "failed", code: "provider_rejected" };
      }
      // Bound the response body as well as the request duration. Never retain provider errors.
      const reader = response.body?.getReader();
      if (!reader) return { state: "unknown", code: "provider_outcome_unknown" };
      let body = "";
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        body += Buffer.from(part.value).toString("utf8");
        if (body.length > 4096) { await reader.cancel(); return { state: "unknown", code: "provider_outcome_unknown" }; }
      }
      const data = JSON.parse(body) as { id?: unknown };
      return typeof data.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(data.id)
        ? { state: "submitted", messageId: data.id }
        : { state: "unknown", code: "provider_outcome_unknown" };
    } catch { return { state: "unknown", code: "provider_outcome_unknown" }; }
  } };
}
