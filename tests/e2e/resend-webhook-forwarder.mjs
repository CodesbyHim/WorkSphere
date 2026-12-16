import { createServer, request as requestUpstream } from "node:http";

const host = "127.0.0.1";
const port = 8787;
const upstreamHost = "127.0.0.1";
const upstreamPort = 4400;
const route = "/api/v1/webhooks/resend/";
const signatureHeaders = ["svix-id", "svix-timestamp", "svix-signature"];

const server = createServer((incoming, outgoing) => {
  if (incoming.method !== "POST" || incoming.url !== route) {
    outgoing.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end("Not found");
    incoming.resume();
    return;
  }

  const started = Date.now();
  let upstreamStatus = "none";
  outgoing.once("finish", () => console.log(`WEBHOOK_RELAY complete upstream=${upstreamStatus} downstream=${outgoing.statusCode} ms=${Date.now() - started}`));
  outgoing.once("close", () => {
    if (!outgoing.writableFinished) console.log(`WEBHOOK_RELAY closed upstream=${upstreamStatus} ms=${Date.now() - started}`);
  });

  const headers = {};
  for (const name of ["content-type", "content-length", ...signatureHeaders]) {
    const value = incoming.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  const upstream = requestUpstream({ host: upstreamHost, port: upstreamPort, method: "POST", path: route, headers }, response => {
    upstreamStatus = String(response.statusCode ?? 502);
    outgoing.writeHead(response.statusCode ?? 502, {
      ...(response.headers["content-type"] ? { "Content-Type": response.headers["content-type"] } : {}),
      "Cache-Control": "no-store",
    });
    response.pipe(outgoing);
  });
  upstream.setTimeout(35_000, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", () => {
    upstreamStatus = "error";
    if (!outgoing.headersSent) outgoing.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end("Webhook receiver unavailable");
  });
  incoming.on("aborted", () => upstream.destroy());
  incoming.pipe(upstream);
});

server.on("error", () => { console.error("Webhook forwarder could not bind its loopback port."); process.exitCode = 1; });
server.listen(port, host, () => console.log(`Resend webhook forwarder listening on http://${host}:${port}${route}`));

function stop() { server.close(() => process.exit()); }
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
