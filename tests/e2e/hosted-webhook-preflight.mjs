import { randomUUID } from "node:crypto";

export const webhookPath = "/api/v1/webhooks/resend/";

export function validateWebhookUrl(value) {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.(?:trycloudflare\.com|ngrok-free\.dev)$/.test(url.hostname) ||
      url.port || url.username || url.password || url.pathname !== webhookPath || url.search || url.hash) {
    throw new Error("Use the current HTTPS trycloudflare.com or ngrok-free.dev URL with the exact Resend webhook path.");
  }
  return url;
}

export async function preflightWebhook(url, request = fetch) {
  let response;
  try {
    response = await request(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", "svix-id": `preflight_${randomUUID()}`,
        "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,invalid" },
      body: '{"type":"email.delivered","data":{}}' });
  } catch {
    throw new Error("Public webhook POST preflight did not receive an HTTP response.");
  }
  let body;
  try { body = await response.json(); } catch { /* Non-API response. */ }
  if (response.status !== 401 || body?.error?.code !== "INVALID_SIGNATURE" ||
      typeof body.error.requestId !== "string" || !body.error.requestId) {
    throw new Error(`Public webhook POST preflight failed (HTTP ${response.status}; API 401 required).`);
  }
  return response.status;
}
