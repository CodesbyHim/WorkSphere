import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { encryptInvitationToken, decryptInvitationToken } from "../src/email/secrets.js";
import { invitationTemplate, invitationUrl } from "../src/email/template.js";
import { createResendProvider } from "../src/email/resend.js";
import { createMailpitProvider } from "../src/email/mailpit.js";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";

const config = () => {
  const result = parseIntegrationEnvironment({ EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "sender@example.test",
    FRONTEND_ORIGIN: "https://app.example.test", AUTH_TRUSTED_ORIGIN: "https://app.example.test",
    INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64url"), v2: randomBytes(32).toString("base64url") }),
    INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
  if (!result.success) throw new Error("Invalid fixture");
  return result.data;
};
it("authenticates ciphertext, nonce, scope and key version and supports retained keys during rotation", () => {
  const env = config();
  const scope = { organizationId: randomUUID(), invitationId: randomUUID(), deliveryId: randomUUID() };
  const token = randomBytes(32).toString("base64url");
  const secret = encryptInvitationToken(env, scope, token);
  expect(secret.nonce).toHaveLength(12);
  expect(Buffer.from(secret.ciphertext).includes(Buffer.from(token))).toBe(false);
  expect(encryptInvitationToken(env, scope, token).nonce).not.toEqual(secret.nonce);
  const rotated = { ...env, INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v2" };
  expect(decryptInvitationToken(rotated, scope, secret)).toBe(token);
  expect(encryptInvitationToken(rotated, scope, token).keyVersion).toBe("v2");
  for (const field of ["organizationId", "invitationId", "deliveryId"]) {
    expect(() => decryptInvitationToken(env, { ...scope, [field]: randomUUID() }, secret)).toThrow("INVITATION_SECRET_UNAVAILABLE");
  }
  expect(() => decryptInvitationToken(env, scope, { ...secret, keyVersion: "missing" })).toThrow("INVITATION_SECRET_UNAVAILABLE");
  const corrupt = Buffer.from(secret.ciphertext); corrupt[0] ^= 1;
  expect(() => decryptInvitationToken(env, scope, { ...secret, ciphertext: corrupt })).toThrow("INVITATION_SECRET_UNAVAILABLE");
  expect(() => decryptInvitationToken(env, scope, { ...secret, nonce: randomBytes(12) })).toThrow("INVITATION_SECRET_UNAVAILABLE");
});
it("escapes untrusted names, strips header controls and builds only fragment URLs from a trusted origin", () => {
  const token = randomBytes(32).toString("base64url");
  const message = invitationTemplate({ origin: "https://app.example.test", token, organization: '<script>\r\nBcc: evil', inviter: '<a href="bad">', role: "member", version: 1 });
  expect(message.html).not.toContain("<script>");
  expect(message.subject).not.toMatch(/[\r\n]/);
  expect(message.text).toContain(`https://app.example.test/invitations/accept#${token}`);
  expect(message.html).toContain("&lt;script&gt;");
  for (const origin of ["https://evil.test/path", "https://a:b@app.example.test", "javascript:alert(1)", "https://app.example.test/?host=evil"]) {
    expect(() => invitationUrl(origin, token)).toThrow();
  }
  expect(() => invitationTemplate({ origin: "https://app.example.test", token, organization: "A", inviter: "B", role: "member", version: 2 })).toThrow("EMAIL_TEMPLATE_UNSUPPORTED");
});
it.each([429, 500, 503])("retries confirmed HTTP %i without retaining provider data", async status => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("secret-provider-detail", { status, headers: { "Retry-After": "120" } }));
  const message = { from: "sender@example.test", to: "recipient@example.test", subject: "Hello", text: "body", html: "body", idempotencyKey: "invitation-stable" };
  const result = await createResendProvider("synthetic", 1000, request).send(message);
  expect(result).toEqual({ state: "retry", code: status === 429 ? "provider_rate_limited" : "provider_unavailable", retryAfterMs: 120000 });
  expect(request.mock.calls[0][1]).toMatchObject({ redirect: "error", headers: { "Idempotency-Key": "invitation-stable" } });
});
it.each([400, 401, 403, 409, 422])("sanitizes permanent HTTP %i failures", async status => {
  const provider = createResendProvider("synthetic", 1000, vi.fn<typeof fetch>().mockResolvedValue(new Response("plaintext-token-provider-error", { status })));
  expect(await provider.send({ from: "a", to: "b", subject: "c", text: "d", html: "e", idempotencyKey: "f" })).toEqual({ state: "failed", code: "provider_rejected" });
});
it("uses unknown on timeout, malformed or oversized success responses and accepts only a safe provider ID", async () => {
  const message = { from: "a", to: "b", subject: "c", text: "d", html: "e", idempotencyKey: "f" };
  for (const request of [vi.fn<typeof fetch>().mockRejectedValue(new Error("secret")),
    vi.fn<typeof fetch>().mockResolvedValue(new Response("not json")),
    vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(5000))),
    vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ id: "unsafe\nvalue" })))]) {
    expect(await createResendProvider("synthetic", 1000, request).send(message)).toEqual({ state: "unknown", code: "provider_outcome_unknown" });
  }
  expect(await createResendProvider("synthetic", 1000, vi.fn<typeof fetch>().mockResolvedValue(new Response('{"id":"safe-id"}'))).send(message)).toEqual({ state: "submitted", messageId: "safe-id" });
});

it("bounds a real stalled HTTP request and sanitizes the ambiguous outcome", async () => {
  const server = createHttpServer(() => {});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test socket");
  try {
    const start = Date.now();
    const provider = createResendProvider("synthetic", 1000, (_url, options) => fetch(`http://127.0.0.1:${address.port}`, options));
    expect(await provider.send({ from: "a", to: "b", subject: "c", text: "d", html: "e", idempotencyKey: "f" })).toEqual({ state: "unknown", code: "provider_outcome_unknown" });
    expect(Date.now() - start).toBeLessThan(3000);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it.each([421, 554, 0])("bounds SMTP sockets and classifies SMTP greeting failure %i", async code => {
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    if (code) socket.end(`${code} Synthetic rejection\r\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test socket");
  try {
    const outcome = await createMailpitProvider("127.0.0.1", address.port, 1000).send({
      from: "sender@example.test", to: "recipient@example.test", subject: "Synthetic", text: "Fixture", html: "Fixture", idempotencyKey: "synthetic-key" });
    expect(outcome.state).toBe(code === 421 ? "retry" : code === 554 ? "failed" : "unknown");
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  } finally { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
