import { createServer } from "node:http";
import { createApp } from "./app.js";
import { parseEnvironment } from "./config/env.js";
import { parseIntegrationEnvironment } from "./config/integrations.js";
import { createDependencies } from "./dependencies/index.js";
import { createSessionService } from "./identity/sessions.js";
import { createInvalidationTransport } from "./realtime/transport.js";
import { createStreams } from "./realtime/streams.js";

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
  const dependencies = createDependencies(environment.data);
  const sessions = createSessionService(dependencies.prisma, environment.data.AUTH_JWT_SECRET);
  const transport = createInvalidationTransport(environment.data);
  const streams = createStreams(dependencies.prisma, sessions, environment.data, transport);
  let shuttingDown = false;
  const server = createServer();
  server.on("request", createApp(dependencies.checks, () => server.listening && !shuttingDown,
    { sessions,
      redis: dependencies.redis, ensureRedisReady: dependencies.ensureRedisReady,
      config: environment.data, integrations: integrations.data, prisma: dependencies.prisma, pool: dependencies.pool }, { transport, streams }));

  server.once("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE" ? "API address is already in use." : "API server could not start.");
    process.exitCode = 1;
    void closeDependencies();
  });
  server.listen(port, host, () => {
    const address = host.includes(":") ? `[${host}]` : host;
    console.log(`API listening on http://${address}:${port}`);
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
    console.log(`API shutdown requested (${signal}).`);

    const deadline = setTimeout(() => {
      console.error("API shutdown deadline exceeded.");
      process.exitCode = 1;
      server.closeAllConnections();
    }, 10_000);
    deadline.unref();

    server.close(async (error) => {
      await closeDependencies();
      clearTimeout(deadline);
      if (error) {
        console.error("API server could not close cleanly.");
        process.exitCode = 1;
        return;
      }

      console.log("API server stopped.");
    });
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") {
    process.on("SIGBREAK", shutdown);
  }
}

startServer();
