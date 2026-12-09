import { NextRequest, NextResponse } from "next/server";
import { apiOrigin } from "@/lib/api-origin";

export const dynamic = "force-dynamic";

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!path.length || path.some((part) => part === "." || part === "..")) {
    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Not found." } }, { status: 404 });
  }
  const headers = new Headers();
  for (const name of ["cookie", "content-type", "x-csrf-token", "x-request-id", "origin", "sec-fetch-site"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const origin = request.headers.get("origin");
    // Next.js can normalize request.url to localhost in development even when
    // the browser reached 127.0.0.1. Host retains the incoming public host.
    const host = request.headers.get("host");
    if (!host || origin !== `${new URL(request.url).protocol}//${host}`) {
      return NextResponse.json({ error: { code: "REQUEST_REJECTED", message: "Request rejected." } }, { status: 403 });
    }
    headers.set("origin", origin);
  }
  try {
    const target = new URL(`/api/v1/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`, apiOrigin());
    const stream = request.method === "GET" && path.length === 3 && path[0] === "organizations"
      && path[2] === "events";
    const upstream = await fetch(target, {
      method: request.method, headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
      cache: "no-store", redirect: "manual",
      signal: stream ? request.signal : AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
    });
    const response = new NextResponse(upstream.body, { status: upstream.status });
    for (const name of ["content-type", "cache-control", "retry-after", "x-request-id", "x-accel-buffering"]) {
      const value = upstream.headers.get(name);
      if (value) response.headers.set(name, value);
    }
    for (const cookie of upstream.headers.getSetCookie()) response.headers.append("set-cookie", cookie);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch {
    return NextResponse.json({ error: { code: "API_UNAVAILABLE", message: "Service temporarily unavailable." } },
      { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
