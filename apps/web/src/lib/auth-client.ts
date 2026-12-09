export interface User {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string,
    public readonly requestId?: string) {
    super(status === 0 ? "Unable to connect. Try again." : code === "AUTHENTICATION_FAILED"
      ? "Authentication failed." : "Request failed. Try again.");
  }
}

function csrfToken() {
  const entry = document.cookie.split("; ").find((part) => part.startsWith("ws_csrf="));
  return entry ? decodeURIComponent(entry.slice("ws_csrf=".length)) : undefined;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
let refreshFlight: Promise<void> | undefined;
let generation = 0;
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("worksphere-session") : undefined;
channel?.addEventListener("message", (event: MessageEvent) => {
  if (event.data === "logout" || event.data === "expired") {
    generation++;
    window.dispatchEvent(new Event("worksphere-session-ended"));
  }
});

function endSession(reason: "logout" | "expired") {
  generation++;
  channel?.postMessage(reason);
  window.dispatchEvent(new Event("worksphere-session-ended"));
}

async function raw<T>(path: string, method: Method, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    const csrf = csrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  let response: Response;
  try {
    response = await fetch(`/api/v1/${path}`, {
      method, headers, credentials: "include", cache: "no-store",
      signal: AbortSignal.timeout(8_000),
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR");
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const error = payload?.error;
    throw new ApiError(response.status, typeof error?.code === "string" ? error.code : "API_ERROR",
      typeof error?.requestId === "string" ? error.requestId : response.headers.get("x-request-id") ?? undefined);
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

async function refresh() {
  if (!refreshFlight) {
    refreshFlight = (async () => {
      // Web Locks serialize rotation across tabs. A waiting tab first checks
      // whether another tab already refreshed the shared access cookie.
      if (typeof navigator !== "undefined" && navigator.locks) {
        await navigator.locks.request("worksphere-refresh", { signal: AbortSignal.timeout(8_000) }, async () => {
          try { await raw("auth/me", "GET"); return; }
          catch (error) { if (!(error instanceof ApiError) || error.status !== 401) throw error; }
          await raw("auth/refresh", "POST");
        });
      } else {
        await raw("auth/refresh", "POST");
      }
    })().finally(() => { refreshFlight = undefined; });
  }
  return refreshFlight;
}

export async function apiRequest<T>(path: string, method: Method = "GET", body?: unknown): Promise<T> {
  const started = generation;
  try {
    const result = await raw<T>(path, method, body);
    if (started !== generation) throw new ApiError(401, "SESSION_ENDED");
    return result;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401 ||
        path === "auth/refresh" || path === "auth/login" || path === "auth/logout" ||
        error.code === "SESSION_ENDED") throw error;
    try { await refresh(); }
    catch (refreshError) {
      if (refreshError instanceof ApiError && refreshError.status === 401) endSession("expired");
      throw refreshError;
    }
    if (started !== generation) throw new ApiError(401, "SESSION_ENDED");
    if (method !== "GET") throw error;
    let result: T;
    try { result = await raw<T>(path, method, body); }
    catch (retryError) {
      if (retryError instanceof ApiError && retryError.status === 401) endSession("expired");
      throw retryError;
    }
    if (started !== generation) throw new ApiError(401, "SESSION_ENDED");
    return result;
  }
}

export const auth = {
  login: async (email: string, password: string) => {
    const started = generation;
    const result = await raw<{ user: User }>("auth/login", "POST", { email, password });
    if (started !== generation) throw new ApiError(401, "SESSION_ENDED");
    generation++;
    return result.user;
  },
  me: async () => (await apiRequest<{ user: User }>("auth/me")).user,
  logout: async () => {
    generation++;
    try { await raw("auth/logout", "POST"); }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 401) throw error; }
    endSession("logout");
  },
};

export function safeDestination(value: string | null): string {
  return value?.startsWith("/api/workspace") &&
    (value.length === 14 || ["/", "?", "#"].includes(value[14])) &&
    !value.includes("\\") && !value.startsWith("//") ? value : "/api/workspace";
}
