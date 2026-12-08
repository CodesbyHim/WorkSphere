export function localDatabase(value: string | undefined, allowedNames: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new Error("An explicit local PostgreSQL URL is required.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    || !allowedNames.includes(url.pathname.slice(1))
    || url.search || url.hash) {
    throw new Error("Refusing an unexpected fixture database target.");
  }
  return url;
}
