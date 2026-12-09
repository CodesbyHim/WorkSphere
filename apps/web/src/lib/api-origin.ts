import "server-only";

export function apiOrigin(): URL {
  const origin = new URL(process.env.CORE_API_BASE_URL ?? "http://127.0.0.1:4000");
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Invalid CORE_API_BASE_URL");
  }
  return origin;
}
