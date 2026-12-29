import { NextRequest, NextResponse } from "next/server";
import { apiOrigin } from "@/lib/api-origin";

export const dynamic = "force-dynamic";

async function readBoundedJson(request: NextRequest) {
  const limit = 4096;
  if (Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body?.getReader();
  const bytes = new Uint8Array(limit);
  let used = 0;
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (used + chunk.value.byteLength > limit) {
          void reader.cancel().catch(() => undefined);
          return null;
        }
        bytes.set(chunk.value, used);
        used += chunk.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return bytes.slice(0, used).buffer;
}

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!path.length || path.some((part) => part === "." || part === "..")) {
    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Not found." } }, { status: 404 });
  }
  const binaryUpload = request.method === "POST" && path.length === 7 && path[0] === "organizations" &&
    path[2] === "projects" && path[4] === "tasks" && path[6] === "attachments";
  const maxUploadBytes = 10_485_760;
  const declaredLength = request.headers.get("content-length");
  if (binaryUpload && declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxUploadBytes) {
    return NextResponse.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Attachment exceeds the upload limit." } },
      { status: 413, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  const headers = new Headers();
  const forwarded = ["cookie", "content-type", "x-csrf-token", "x-request-id", "idempotency-key", "origin", "sec-fetch-site",
    ...(binaryUpload ? ["x-attachment-filename", "x-attachment-media-type"] : [])];
  for (const name of forwarded) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const origin = request.headers.get("origin");
    // Next.js can normalize request.url to localhost in development even when
    // the browser reached 127.0.0.1. Host retains the incoming public host.
    const host = request.headers.get("host");
    if (!host || origin !== `${new URL(request.url).protocol}//${host}`) {
      return NextResponse.json({ error: { code: "REQUEST_REJECTED", message: "Request rejected." } },
        { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    headers.set("origin", origin);
  }
  let oversizedUpload = false;
  try {
    const target = new URL(`/api/v1/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`, apiOrigin());
    const stream = request.method === "GET" && path.length === 3 && path[0] === "organizations"
      && path[2] === "events";
    const invitationWrite = request.method === "POST" && path.length === 3 && path[1] === "invitations" &&
      ((path[0] === "auth" && path[2] === "provision") || (path[0] === "organizations" && path[2] === "accept"));
    const normalizedPath = path.join("/").toLowerCase();
    const identityWrite = (request.method === "PATCH" && normalizedPath === "auth/account") ||
      (request.method === "POST" && (normalizedPath === "auth/account/password" ||
        normalizedPath.startsWith("auth/account/email-verification/") ||
        normalizedPath.startsWith("auth/registration/") || normalizedPath.startsWith("auth/password-reset/")));
    let body: BodyInit | null | undefined;
    if (!["GET", "HEAD"].includes(request.method)) {
      if (binaryUpload && request.body) {
        let total = 0;
        body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            total += chunk.byteLength;
            if (total > maxUploadBytes) {
              oversizedUpload = true;
              controller.error(new Error("UPLOAD_TOO_LARGE"));
              return;
            }
            controller.enqueue(chunk);
          },
        }));
      } else body = invitationWrite || identityWrite ? await readBoundedJson(request) : await request.arrayBuffer();
    }
    if (body === null) {
      return NextResponse.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." } },
        { status: 413, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    const upstream = await fetch(target, {
      method: request.method, headers,
      body,
      ...(binaryUpload && body ? { duplex: "half" } : {}),
      cache: "no-store", redirect: "manual",
      signal: stream ? request.signal : AbortSignal.any([request.signal, AbortSignal.timeout(binaryUpload ? 60_000 : 8_000)]),
    });
    const response = new NextResponse(upstream.body, { status: upstream.status });
    for (const name of ["content-type", "cache-control", "referrer-policy", "retry-after", "x-request-id", "x-accel-buffering"]) {
      const value = upstream.headers.get(name);
      if (value) response.headers.set(name, value);
    }
    for (const cookie of upstream.headers.getSetCookie()) response.headers.append("set-cookie", cookie);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch {
    if (oversizedUpload) return NextResponse.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Attachment exceeds the upload limit." } },
      { status: 413, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    return NextResponse.json({ error: { code: "API_UNAVAILABLE", message: "Service temporarily unavailable." } },
      { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
