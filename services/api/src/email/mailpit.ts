import nodemailer from "nodemailer";
import { createConnection, type Socket } from "node:net";
import type { EmailProvider } from "./provider.js";

export function createMailpitProvider(host: string, port: number, timeoutMs: number): EmailProvider {
  return { async send(message) {
    let socket: Socket | undefined;
    const transport = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true,
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs,
      disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
      getSocket(_options, callback) {
        socket = createConnection({ host, port });
        let connected = false;
        socket.once("error", () => { if (!connected) callback(new Error("SMTP_CONNECTION_FAILED"), false); });
        socket.once("connect", () => { connected = true; callback(null, { connection: socket }); });
      },
    });
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        transport.sendMail({ from: message.from, to: message.to, subject: message.subject,
          text: message.text, html: message.html, messageId: `<${message.idempotencyKey}@mail.worksphere.invalid>` }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          controller.abort(); socket?.destroy(); transport.close(); reject(new Error("SMTP_TIMEOUT"));
        }, timeoutMs); }),
      ]);
      if (result.accepted.length === 1) return { state: "submitted", messageId: result.messageId };
      return { state: "failed", code: "provider_rejected" };
    } catch (error) {
      const code = (error as { responseCode?: number }).responseCode;
      if (!controller.signal.aborted && code && code >= 400 && code < 500) return { state: "retry", code: "provider_unavailable" };
      if (!controller.signal.aborted && code && code >= 500) return { state: "failed", code: "provider_rejected" };
      // SMTP has no durable idempotency guarantee; a lost final reply must never trigger an automatic resend.
      return { state: "unknown", code: "provider_outcome_unknown" };
    } finally { clearTimeout(timer); socket?.destroy(); transport.close(); }
  } };
}
