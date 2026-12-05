import { createServer } from "node:http";
import { createApp } from "./app.js";
import { parseEnvironment } from "./config/env.js";

function startServer() {
  const environment = parseEnvironment(process.env);
  if (!environment.success) {
    const fields = environment.error.issues.map((issue) => issue.path.join("."));
    console.error(`Invalid API environment variables (${fields.join(", ")}).`);
    process.exitCode = 1;
    return;
  }

  const { API_HOST: host, API_PORT: port } = environment.data;
  let shuttingDown = false;
  const server = createServer();
  server.on("request", createApp(() => server.listening && !shuttingDown));

  server.once("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE" ? "API address is already in use." : "API server could not start.");
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    const address = host.includes(":") ? `[${host}]` : host;
    console.log(`API listening on http://${address}:${port}`);
  });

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

    server.close((error) => {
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
