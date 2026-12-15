export type EmailMessage = { from: string; to: string; subject: string; text: string; html: string; idempotencyKey: string };
export type EmailOutcome =
  | { state: "submitted"; messageId: string }
  | { state: "retry"; code: "provider_rate_limited" | "provider_unavailable"; retryAfterMs?: number }
  | { state: "failed"; code: "provider_rejected" }
  | { state: "unknown"; code: "provider_outcome_unknown" };
export interface EmailProvider { send(message: EmailMessage): Promise<EmailOutcome> }
