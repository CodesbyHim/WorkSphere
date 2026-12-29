import { createServer } from "node:http";
import { createApp } from "./app.js";
import { parseEnvironment } from "./config/env.js";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createDependencies } from "./dependencies/index.js";
import { createSessionService } from "./identity/sessions.js";
import { createInvalidationTransport } from "./realtime/transport.js";
import { createStreams } from "./realtime/streams.js";
import { operationalLog } from "./observability.js";
import { createIdentityEmailRuntime, readIdentityEmailSettings } from "./email/identity-intake.js";

function startServer() {
  const environment = parseEnvironment(process.env);
  if (!environment.success) {
    const fields = environment.error.issues.map((issue) => issue.path.join("."));
    console.error(`Invalid API environment variables (${fields.join(", ")}).`);
    process.exitCode = 1;
    return;
  }

  const integrations = parseIntegrationEnvironment(process.env);
  if (!integrations.success) {
    const fields = integrations.error.issues.map((issue) => issue.path.join("."));
    console.error(`Invalid integration environment variables (${fields.join(", ")}).`);
    process.exitCode = 1;
    return;
  }

  const { API_HOST: host, API_PORT: port } = environment.data;
  let settings;
  if (integrations.data.ACCOUNT_EMAIL_VERIFICATION_ENABLED || integrations.data.REGISTRATION_ENABLED ||
      integrations.data.PASSWORD_RECOVERY_ENABLED || process.env.IDENTITY_EMAIL_ENABLED === "true") {
    try {
      settings = readIdentityEmailSettings(process.env);
      if (!settings?.enabled) throw new Error();
    } catch {
      console.error("Account lifecycle features require enabled identity email and valid keys.");
      process.exitCode = 1;
      return;
    }
  }
  const dependencies = createDependencies(environment.data);
  const identityEmail = settings && createIdentityEmailRuntime(dependencies.prisma, integrations.data, settings,
    async () => { throw new Error("Identity reservation runs in the email worker."); });
  const sessions = createSessionService(dependencies.prisma, environment.data.AUTH_JWT_SECRET);
  const transport = createInvalidationTransport(environment.data);
  const streams = createStreams(dependencies.prisma, sessions, environment.data, transport);
  let shuttingDown = false;
  const server = createServer();
  server.on("request", createApp(dependencies.checks, () => server.listening && !shuttingDown,
    { sessions,
      redis: dependencies.redis, ensureRedisReady: dependencies.ensureRedisReady,
      config: environment.data, integrations: integrations.data, identityEmail, prisma: dependencies.prisma, pool: dependencies.pool }, { transport, streams }));

  server.once("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE" ? "API address is already in use." : "API server could not start.");
    process.exitCode = 1;
    void closeDependencies();
  });
  server.listen(port, host, () => {
    const address = host.includes(":") ? `[${host}]` : host;
    operationalLog("service.started","info",{component:"http",host:address,port});
  });

  async function closeDependencies() {
    streams.close();
    transport.close();
    try {
      await dependencies.close();
    } catch {
      console.error("API dependency connections could not close cleanly.");
      process.exitCode = 1;
    }
  }

  function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) return;
    shuttingDown = true;
    operationalLog("service.shutdown.requested","info",{component:"http",signal});

    const deadline = setTimeout(() => {
      operationalLog("service.shutdown.deadline","error",{component:"http",errorCode:"SHUTDOWN_DEADLINE"});
      process.exitCode = 1;
      server.closeAllConnections();
    }, 10_000);
    deadline.unref();

    // Long-lived SSE responses must end before HTTP connection draining can finish.
    streams.close();
    server.close(async (error) => {
      await closeDependencies();
      clearTimeout(deadline);
      if (error) {
        console.error("API server could not close cleanly.");
        process.exitCode = 1;
        return;
      }

      operationalLog("service.stopped","info",{component:"http"});
    });
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") {
    process.on("SIGBREAK", shutdown);
  }
}

startServer();
