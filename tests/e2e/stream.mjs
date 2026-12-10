import assert from "node:assert/strict";

const base = "http://127.0.0.1:3400";
const id = n => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: {
  origin: base, "content-type": "application/json",
}, body: JSON.stringify({ email: "cobalt-owner@example.test", password: process.env.E2E_PASSWORD }),
signal: AbortSignal.timeout(10_000) });
assert.equal(login.status, 200, "proxy login");
const cookies = login.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
const csrf = /(?:^|; )ws_csrf=([^;]+)/.exec(cookies)?.[1];
assert.ok(csrf, "CSRF cookie");
assert.equal((await fetch(`${base}/api/v1/organizations/${id(1)}/events`)).status, 401,
  "unauthenticated stream rejected");
assert.equal((await fetch(`${base}/api/v1/organizations/${id(2)}/events`, { headers: { cookie: cookies } })).status,
  404, "foreign organization stream rejected");
const streamController = new AbortController();
const directController = new AbortController();
const direct = await fetch(`http://127.0.0.1:4400/api/v1/organizations/${id(1)}/events`, {
  headers: { cookie: cookies, origin: base }, signal: directController.signal,
});
assert.equal(direct.status, 200, "direct SSE establishment");
directController.abort();
const stream = await fetch(`${base}/api/v1/organizations/${id(1)}/events`, { headers: { cookie: cookies,
  origin: base, accept: "text/event-stream" }, signal: streamController.signal });
assert.equal(stream.status, 200, `proxy SSE establishment: ${stream.status === 200 ? "ok" : await stream.text()}`);
assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
assert.equal(stream.headers.get("x-accel-buffering"), "no");
const reader = stream.body.getReader();
const first = await Promise.race([reader.read(), new Promise((_, reject) => setTimeout(() => reject(Error("SSE first chunk timeout")), 5_000))]);
assert.match(new TextDecoder().decode(first.value), /: connected/);
const change = await fetch(`${base}/api/v1/organizations/${id(1)}/projects/${id(61)}/tasks/${id(81)}`, {
  method: "PATCH", headers: { cookie: cookies, origin: base, "content-type": "application/json", "x-csrf-token": csrf },
  body: JSON.stringify({ expectedVersion: 1, title: "Streaming verification" }), signal: AbortSignal.timeout(10_000),
});
assert.equal(change.status, 200, "committed task mutation");
let message = "";
const deadline = Date.now() + 5_000;
while (!message.includes("tasks.changed") && Date.now() < deadline) {
  const remaining = deadline - Date.now();
  const next = await Promise.race([reader.read(), new Promise((_, reject) => setTimeout(() => reject(Error("SSE invalidation timeout")), remaining))]);
  if (next.done) throw Error("SSE closed before invalidation");
  message += new TextDecoder().decode(next.value);
}
assert.match(message, /event: invalidate/);
assert.match(message, /"taskId":"00000000-013b-4000-8000-000000000081"/);
streamController.abort();
await reader.cancel().catch(() => undefined);
console.log("STREAM_PROXY_VERIFIED");
