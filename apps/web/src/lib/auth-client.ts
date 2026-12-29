export interface User {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
}

export interface AccountProfile {
  id: string;
  normalizedEmail: string;
  displayName: string;
  emailVerifiedAt: string | null;
  selfServiceRecoveryAvailable: boolean;
  canRequestEmailVerification: boolean;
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
  try { return entry ? decodeURIComponent(entry.slice("ws_csrf=".length)) : undefined; }
  catch { return undefined; }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type SessionChange = "login" | "logout" | "expired";
let refreshFlight: { generation: number; promise: Promise<void> } | undefined;
let generation = 0;
let sessionRequests = new AbortController();
let signingOut = false;
let workspaceSession: { csrf: string | undefined } | undefined;
const sessionChannel = "worksphere-session";
const channel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
  ? new BroadcastChannel(sessionChannel) : undefined;

export function getSessionGeneration() {
  return generation;
}

function invalidateSession() {
  generation++;
  workspaceSession = undefined;
  sessionRequests.abort();
  sessionRequests = new AbortController();
  window.dispatchEvent(new Event("worksphere-session-invalidated"));
}

function receiveSessionChange(value: unknown) {
  if (value === "login" || value === "logout" || value === "expired") {
    invalidateSession();
    window.dispatchEvent(new Event("worksphere-session-ended"));
  }
}

channel?.addEventListener("message", (event: MessageEvent) => receiveSessionChange(event.data));
if (!channel && typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === sessionChannel) receiveSessionChange(event.newValue);
  });
}

function announceSessionChange(reason: SessionChange) {
  receiveSessionChange(reason);
  if (channel) channel.postMessage(reason);
  else {
    try {
      window.localStorage.setItem(sessionChannel, reason);
      window.localStorage.removeItem(sessionChannel);
    } catch {
      // Storage may be disabled. The current tab is already invalidated.
    }
  }
}

function assertGeneration(started: number) {
  if (started !== generation) throw new ApiError(401, "SESSION_ENDED");
}

function assertWorkspaceSession() {
  if (workspaceSession && workspaceSession.csrf !== csrfToken()) {
    receiveSessionChange("login");
    throw new ApiError(401, "SESSION_ENDED");
  }
}

async function raw<T>(path: string, method: Method, body?: unknown, signal?: AbortSignal, csrf?: string, idempotencyKey?: string): Promise<T> {
  signal?.throwIfAborted();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    if (csrf) headers["X-CSRF-Token"] = csrf;
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  }
  let response: Response;
  const deadline = AbortSignal.timeout(8_000);
  try {
    response = await fetch(`/api/v1/${path}`, {
      method, headers, credentials: "include", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    signal?.throwIfAborted();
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

function withSessionLock<T>(operation: () => Promise<T>) {
  return navigator.locks
    ? navigator.locks.request("worksphere-refresh", { signal: AbortSignal.timeout(8_000) }, operation)
    : operation();
}

function refresh(started: number, csrf: string | undefined) {
  if (refreshFlight?.generation !== started) {
    const promise = withSessionLock(async () => {
      assertGeneration(started);
      assertWorkspaceSession();
      // A waiting tab first checks whether another tab refreshed the shared cookie.
      if (navigator.locks) {
        try { await raw("auth/me", "GET"); return; }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 401) throw error; }
      }
      assertGeneration(started);
      assertWorkspaceSession();
      await raw("auth/refresh", "POST", undefined, undefined, csrf);
    }).finally(() => { if (refreshFlight?.promise === promise) refreshFlight = undefined; });
    refreshFlight = { generation: started, promise };
  }
  return refreshFlight.promise;
}

export async function apiRequest<T>(path: string, method: Method = "GET", body?: unknown,
  options: { signal?: AbortSignal; idempotencyKey?: string } = {}): Promise<T> {
  if (signingOut) throw new ApiError(401, "SESSION_ENDED");
  assertWorkspaceSession();
  const started = generation;
  const csrf = workspaceSession ? workspaceSession.csrf : csrfToken();
  const { signal } = options;
  const requestSignal = signal ? AbortSignal.any([sessionRequests.signal, signal]) : sessionRequests.signal;
  function assertCurrent() {
    assertGeneration(started);
    assertWorkspaceSession();
    signal?.throwIfAborted();
  }
  try {
    const result = await raw<T>(path, method, body, requestSignal, csrf, options.idempotencyKey);
    assertCurrent();
    return result;
  } catch (error) {
    assertCurrent();
    if (!(error instanceof ApiError) || error.status !== 401 ||
        path === "auth/refresh" || path === "auth/login" || path === "auth/logout" ||
        error.code === "SESSION_ENDED") throw error;
    try { await refresh(started, csrf); }
    catch (refreshError) {
      assertCurrent();
      if (refreshError instanceof ApiError && refreshError.status === 401) announceSessionChange("expired");
      throw refreshError;
    }
    assertCurrent();
    if (method !== "GET") throw error;
    let result: T;
    try { result = await raw<T>(path, method, body, requestSignal); }
    catch (retryError) {
      assertCurrent();
      if (retryError instanceof ApiError && retryError.status === 401) announceSessionChange("expired");
      throw retryError;
    }
    assertCurrent();
    return result;
  }
}

export async function apiUpload<T>(path: string, file: File, filename: string, contentType: string,
  options: { signal?: AbortSignal } = {}): Promise<T> {
  if (signingOut) throw new ApiError(401, "SESSION_ENDED");
  assertWorkspaceSession();
  const started = generation;
  const csrf = workspaceSession ? workspaceSession.csrf : csrfToken();
  const { signal } = options;
  const requestSignal = signal ? AbortSignal.any([sessionRequests.signal, signal]) : sessionRequests.signal;
  let response: Response;
  try {
    response = await fetch(`/api/v1/${path}`, {
      method: "POST", credentials: "include", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/octet-stream",
        "X-Attachment-Filename": filename, "X-Attachment-Media-Type": contentType,
        ...(csrf ? { "X-CSRF-Token": csrf } : {}) },
      body: file, signal: AbortSignal.any([requestSignal, AbortSignal.timeout(30_000)]),
    });
  } catch {
    assertGeneration(started);
    assertWorkspaceSession();
    signal?.throwIfAborted();
    throw new ApiError(0, "NETWORK_ERROR");
  }
  assertGeneration(started);
  assertWorkspaceSession();
  signal?.throwIfAborted();
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const error = payload?.error;
    const failure = new ApiError(response.status, typeof error?.code === "string" ? error.code : "API_ERROR",
      typeof error?.requestId === "string" ? error.requestId : response.headers.get("x-request-id") ?? undefined);
    if (failure.status === 401 && failure.code !== "SESSION_ENDED") {
      try { await refresh(started, csrf); }
      catch (refreshError) {
        assertGeneration(started); assertWorkspaceSession(); signal?.throwIfAborted();
        if (refreshError instanceof ApiError && refreshError.status === 401) announceSessionChange("expired");
        throw refreshError;
      }
      assertGeneration(started); assertWorkspaceSession(); signal?.throwIfAborted();
    }
    throw failure;
  }
  return response.json() as Promise<T>;
}

export const auth = {
  requestRegistration: (email: string, signal?: AbortSignal) =>
    raw<{ accepted: true }>("auth/registration/request", "POST", { email }, signal),
  checkRegistration: (token: string, signal?: AbortSignal) =>
    raw<void>("auth/registration/check", "POST", { token }, signal),
  completeRegistration: (token: string, displayName: string, password: string, signal?: AbortSignal) =>
    raw<{ registered: true }>("auth/registration/complete", "POST", { token, displayName, password }, signal),
  requestPasswordReset: (email: string, signal?: AbortSignal) =>
    raw<{ accepted: true }>("auth/password-reset/request", "POST", { email }, signal),
  checkPasswordReset: (token: string, signal?: AbortSignal) =>
    raw<void>("auth/password-reset/check", "POST", { token }, signal),
  completePasswordReset: (token: string, newPassword: string, signal?: AbortSignal) =>
    raw<void>("auth/password-reset/complete", "POST", { token, newPassword }, signal),
  login: async (email: string, password: string) => {
    const started = generation;
    if (!navigator.locks && refreshFlight) await refreshFlight.promise.catch(() => undefined);
    return withSessionLock(async () => {
      assertGeneration(started);
      const result = await raw<{ user: User }>("auth/login", "POST", { email, password });
      assertGeneration(started);
      announceSessionChange("login");
      return result.user;
    });
  },
  me: async () => (await apiRequest<{ user: User }>("auth/me")).user,
  account: async (signal?: AbortSignal) => (await apiRequest<{ account: AccountProfile }>(
    "auth/account", "GET", undefined, { signal })).account,
  updateAccount: async (displayName: string) => (await apiRequest<{ account: AccountProfile }>(
    "auth/account", "PATCH", { displayName })).account,
  requestEmailVerification: (currentPassword: string) => apiRequest<{ accepted: true }>(
    "auth/account/email-verification/request", "POST", { currentPassword }),
  changePassword: async (currentPassword: string, newPassword: string) => {
    if (signingOut) throw new ApiError(401, "SESSION_ENDED");
    assertWorkspaceSession();
    const started = generation;
    const csrf = workspaceSession ? workspaceSession.csrf : csrfToken();
    const signal = sessionRequests.signal;
    if (!navigator.locks && refreshFlight) await refreshFlight.promise.catch(() => undefined);
    try {
      await withSessionLock(async () => {
        assertGeneration(started);
        assertWorkspaceSession();
        await raw<void>("auth/account/password", "POST", { currentPassword, newPassword }, signal, csrf);
        // A successful response clears cookies before fetch resolves.
        assertGeneration(started);
        announceSessionChange("logout");
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "AUTHENTICATION_FAILED" && started === generation) {
        // Reconcile an expired or revoked session without replaying the password write.
        await apiRequest("auth/me");
      }
      throw error;
    }
  },
  invitationSession: async (signal?: AbortSignal) => (await (csrfToken()
    ? apiRequest<{ user: User }>("auth/me", "GET", undefined, { signal })
    : raw<{ user: User }>("auth/me", "GET", undefined, signal))).user,
  invitationCapabilities: (signal: AbortSignal) =>
    raw<{ manualProvisioning: boolean }>("auth/invitations/capabilities", "GET", undefined, signal),
  provisionInvitation: (token: string, displayName: string, password: string, signal: AbortSignal) =>
    raw<{ provisioned: true }>("auth/invitations/provision", "POST", { token, displayName, password }, signal),
  verifyWorkspace: async (userId: string, signal: AbortSignal) => {
    const csrf = csrfToken();
    const { user } = await apiRequest<{ user: User }>("auth/me", "GET", undefined, { signal });
    if (user.id !== userId || csrf !== csrfToken()) {
      receiveSessionChange("login");
      throw new ApiError(401, "SESSION_ENDED");
    }
    // Express derives this proof from the session ID. Rotation preserves it.
    workspaceSession = { csrf };
  },
  checkWorkspace: assertWorkspaceSession,
  logout: async () => {
    if (signingOut) return;
    assertWorkspaceSession();
    const csrf = csrfToken();
    const previousWorkspace = workspaceSession;
    signingOut = true;
    invalidateSession();
    const started = generation;
    try {
      if (!navigator.locks && refreshFlight) await refreshFlight.promise.catch(() => undefined);
      await withSessionLock(async () => {
        assertGeneration(started);
        if (csrf !== csrfToken()) {
          receiveSessionChange("login");
          throw new ApiError(401, "SESSION_ENDED");
        }
        try { await raw("auth/logout", "POST", undefined, undefined, csrf); }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 401) throw error; }
        assertGeneration(started);
        announceSessionChange("logout");
      });
    } catch (error) {
      if (started === generation) {
        if (csrf !== csrfToken()) receiveSessionChange("login");
        else workspaceSession = previousWorkspace;
      }
      throw error;
    } finally {
      signingOut = false;
    }
  },
};

export function safeDestination(value: string | null): string {
  return value?.startsWith("/api/workspace") &&
    (value.length === 14 || ["/", "?", "#"].includes(value[14])) &&
    !value.includes("\\") && !value.startsWith("//") ? value : "/api/workspace";
}
