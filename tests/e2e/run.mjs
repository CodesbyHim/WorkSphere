import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { createServer } from "node:net";
import { webhookPath, validateWebhookUrl, preflightWebhook } from "./hosted-webhook-preflight.mjs";
import { inspectDisposableWebhook } from "./hosted-invitation-diagnostics.mjs";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "../..");
const password = randomBytes(24).toString("hex");
const suffix = randomBytes(6).toString("hex");
const containers = [], children = [];
let hostedStackReady = false;
function resolvePort(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be an integer from 1 to 65535`);
  return port;
}
const postgresPort = resolvePort("E2E_POSTGRES_PORT", 55434);
const redisPort = resolvePort("E2E_REDIS_PORT", 55381);
const rustfsPort = resolvePort("E2E_RUSTFS_PORT", 19000);
const registrationJourney = process.argv.includes("--registration");
const recoveryJourney = process.argv.includes("--password-recovery");
const verificationJourney = process.argv.includes("--account-email-verification");
const identityJourney = registrationJourney || recoveryJourney || verificationJourney;
const outputArgument = process.argv.find(argument => argument.startsWith("--e2e-output="));
const outputName = outputArgument?.slice("--e2e-output=".length);
if (outputArgument && !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(outputName ?? "")) {
  throw new Error("Use a unique, lowercase, hyphenated name for --e2e-output.");
}
const browserOutput = outputName ? resolve(root, "test-results", outputName) : undefined;
if (browserOutput && existsSync(browserOutput)) throw new Error("Choose a new --e2e-output directory to preserve existing evidence.");
const browserIntegrations = process.argv.includes("--browser-integrations");
const hostedInvitation = process.argv.includes("--hosted-invitation");
const smtpPort = resolvePort("E2E_MAILPIT_SMTP_PORT", 55125);
const httpPort = resolvePort("E2E_MAILPIT_HTTP_PORT", 55825);
const rustfsImage = "rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c";
if (postgresPort === redisPort || [3400, 4400, 8000].includes(postgresPort) || [3400, 4400, 8000].includes(redisPort)) {
  throw new Error("E2E database and Redis ports must be distinct from each other and the web, API, and analytics ports (3400, 4400, 8000)");
}
const env = { ...process.env, NODE_ENV: "test", POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: String(postgresPort),
  POSTGRES_DB: "worksphere_test", POSTGRES_USER: "worksphere_fixture_writer", POSTGRES_PASSWORD: password,
  REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), REDIS_PASSWORD: password,
  TEST_REDIS_PORT: String(redisPort), TEST_REDIS_PASSWORD: password, AUTH_JWT_SECRET: randomBytes(32).toString("base64url"),
  AUTH_TRUSTED_ORIGIN: "http://127.0.0.1:3400", API_HOST: "127.0.0.1", API_PORT: "4400",
  AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true",
  CORE_API_BASE_URL: "http://127.0.0.1:4400", E2E_PASSWORD: randomBytes(24).toString("hex"),
  ANALYTICS_HOST: "127.0.0.1", ANALYTICS_PORT: "8000", ANALYTICS_BASE_URL: "http://127.0.0.1:8000",
  ANALYTICS_INTERNAL_SECRET: randomBytes(32).toString("base64url"),
  ANALYTICS_RETRY_BASE_MS: "100", ANALYTICS_RETRY_MAX_MS: "1000",
  ANALYTICS_DISPATCHER_POLL_MS: "100", ANALYTICS_HTTP_TIMEOUT_MS: "5000" };
env.TEST_DATABASE_URL = `postgresql://worksphere_fixture_writer:${password}@127.0.0.1:${postgresPort}/worksphere_test`;
env.MIGRATION_DATABASE_URL = `postgresql://postgres:${password}@127.0.0.1:${postgresPort}/worksphere_test`;
env.E2E_REGISTRATION = registrationJourney ? "1" : "0";
env.E2E_PASSWORD_RECOVERY = recoveryJourney ? "1" : "0";
env.E2E_ACCOUNT_EMAIL_VERIFICATION = verificationJourney ? "1" : "0";
env.E2E_BROWSER_INTEGRATIONS = browserIntegrations ? "1" : "0";
env.E2E_HOSTED_INVITATION = hostedInvitation ? "1" : "0";
if (browserOutput) env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = resolve(browserOutput, ".last-run.json");
function docker(args, input) {
  const result = spawnSync("docker", args, { env, input, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Docker operation failed: ${args[0]}: ${(result.stderr || result.error?.message || "unknown error").replaceAll(password, "[redacted]")}`);
  return result.stdout;
}
function node(args, cwd = root, background = false) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit" });
  if (background) { children.push(child); child.on("exit", (code, signal) => {
    if (code !== 0 && signal !== "SIGTERM") console.error(`Owned test process exited: ${args.at(-1)} (${code ?? signal})`);
  }); return child; }
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("exit", (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`Verification command exited with ${code ?? signal ?? "unknown status"}`));
    });
  });
}
function readyWorker(script, marker) {
  const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: root, env,
    stdio: ["inherit", "pipe", "inherit"] });
  children.push(child);
  return new Promise((done, fail) => {
    let output = "";
    let settled = false;
    const timeout = setTimeout(() => finish(new Error(`Required worker did not become ready: ${marker}`)), 15_000);
    const finish = error => { if (settled) return; settled = true; clearTimeout(timeout); child.off("exit", exited); error ? fail(error) : done(child); };
    const exited = () => finish(new Error(`Required worker exited before readiness: ${marker}`));
    child.once("exit", exited);
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      output = (output + value).slice(-1024);
      if (!settled && output.includes(marker)) { console.log(marker); finish(); }
    });
  });
}
const pause = ms => new Promise(done => setTimeout(done, ms));
async function ready(url, child) {
  for (let i = 0; i < 90; i++) {
    if (child.exitCode !== null) throw new Error(`Owned test service exited before readiness: ${url}`);
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* startup */ }
    await pause(500);
  }
  throw new Error(`Service not ready: ${url}`);
}
async function startMailpit() {
  for (const port of [smtpPort, httpPort]) {
    await new Promise((done, fail) => {
      const probe = createServer();
      probe.once("error", () => fail(new Error(`Dedicated Mailpit port unavailable: ${port}`)));
      probe.listen(port, "127.0.0.1", () => probe.close(done));
    });
  }
  env.TEST_MAILPIT_SMTP_PORT = String(smtpPort);
  env.TEST_MAILPIT_HTTP_PORT = String(httpPort);
  const mailpit = `worksphere-e2e-mailpit-${suffix}`;
  docker(["create", "--name", mailpit, "-p", `127.0.0.1:${smtpPort}:1025`, "-p", `127.0.0.1:${httpPort}:8025`,
    "axllent/mailpit:v1.29.2@sha256:030f06031ce5c60913ac9363da1ab0d4be6fd2a78147dd0e1ca0fcac665d6b34", "--smtp-disable-rdns", "--disable-version-check"]);
  containers.push(mailpit); docker(["start", mailpit]);
  let mailReady = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { if ((await fetch(`http://127.0.0.1:${httpPort}/api/v1/messages`, { signal: AbortSignal.timeout(1000) })).ok) { mailReady = true; break; } } catch { /* startup */ }
    await pause(500);
  }
  if (!mailReady) throw new Error("Isolated Mailpit did not become ready");
}
try {
  // Refuse an existing listener, rather than accidentally testing another stack.
  for (const port of [3400, 4400, postgresPort, redisPort, ...(identityJourney ? [] : [8000])]) {
    await new Promise((done, fail) => {
      const probe = createServer();
      probe.once("error", () => fail(new Error(`Dedicated test port unavailable: ${port}`)));
      probe.listen(port, "127.0.0.1", () => probe.close(done));
    });
  }
  // Fresh names and no mounts: never reuse a cluster or volume, even after a failed run.
  const pg = `worksphere-e2e-pg-${suffix}`, redis = `worksphere-e2e-redis-${suffix}`;
  docker(["create", "--name", pg, "-p", `127.0.0.1:${postgresPort}:5432`, "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=worksphere_test", "postgres:17.12-alpine"]); containers.push(pg);
  docker(["start", pg]);
  docker(["create", "--name", redis, "-p", `127.0.0.1:${redisPort}:6379`, "redis:7.4.12-alpine", "redis-server", "--requirepass", password]); containers.push(redis);
  docker(["start", redis]);
  if (browserIntegrations) {
    const access = `test${randomBytes(12).toString("hex")}`, secret = randomBytes(32).toString("hex");
    const rustfs = `worksphere-e2e-rustfs-${suffix}`, mailpit = `worksphere-e2e-mailpit-${suffix}`;
    env.OBJECT_STORAGE_PROVIDER = "rustfs"; env.OBJECT_STORAGE_ENDPOINT = `http://127.0.0.1:${rustfsPort}`;
    env.OBJECT_STORAGE_REGION = "us-east-1"; env.OBJECT_STORAGE_BUCKET = `worksphere-test-${suffix}`;
    env.OBJECT_STORAGE_ACCESS_KEY_ID = access; env.OBJECT_STORAGE_SECRET_ACCESS_KEY = secret;
    env.EMAIL_PROVIDER = "mailpit"; env.EMAIL_FROM = "worksphere@example.test";
    env.FRONTEND_ORIGIN = "http://127.0.0.1:3400";
    env.MAILPIT_HOST = "127.0.0.1"; env.MAILPIT_PORT = String(smtpPort);
    env.INVITATION_VERIFICATION_MODE = "email"; env.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION = "browser_v1";
    env.INVITATION_TOKEN_ENCRYPTION_KEYS = JSON.stringify({ browser_v1: randomBytes(32).toString("base64url") });
    for (const port of [rustfsPort, smtpPort, httpPort]) await new Promise((done, fail) => {
      const probe = createServer(); probe.once("error", () => fail(new Error(`Dedicated integration port unavailable: ${port}`)));
      probe.listen(port, "127.0.0.1", () => probe.close(done));
    });
    docker(["create", "--name", rustfs, "-p", `127.0.0.1:${rustfsPort}:9000`, "-e", `RUSTFS_ACCESS_KEY=${access}`,
      "-e", `RUSTFS_SECRET_KEY=${secret}`, "-e", "RUSTFS_CONSOLE_ENABLE=false", rustfsImage, "/data"]);
    containers.push(rustfs); docker(["start", rustfs]);
    docker(["create", "--name", mailpit, "-p", `127.0.0.1:${smtpPort}:1025`, "-p", `127.0.0.1:${httpPort}:8025`,
      "axllent/mailpit:v1.29.2@sha256:030f06031ce5c60913ac9363da1ab0d4be6fd2a78147dd0e1ca0fcac665d6b34", "--smtp-disable-rdns", "--disable-version-check"]);
    containers.push(mailpit); docker(["start", mailpit]);
    env.E2E_MAILPIT_HTTP_URL = `http://127.0.0.1:${httpPort}`;
    for (let i=0;i<90;i++) { try { if ((await fetch(`${env.OBJECT_STORAGE_ENDPOINT}/health/ready`)).ok) break; } catch {} await pause(500); }
    for (let i=0;i<60;i++) { try { if ((await fetch(`${env.E2E_MAILPIT_HTTP_URL}/api/v1/messages`)).ok) break; } catch {} await pause(500); }
    const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
    const s3 = new S3Client({ region: env.OBJECT_STORAGE_REGION, endpoint: env.OBJECT_STORAGE_ENDPOINT, forcePathStyle: true,
      credentials: { accessKeyId: access, secretAccessKey: secret } });
    await s3.send(new CreateBucketCommand({ Bucket: env.OBJECT_STORAGE_BUCKET })); s3.destroy();
  }
  let databaseReady = false;
  for (let i = 0; i < 60; i++) {
    try { docker(["exec", pg, "pg_isready", "-U", "postgres", "-d", "worksphere_test"]); databaseReady = true; break; } catch { await pause(500); }
  }
  if (!databaseReady) throw new Error("Isolated PostgreSQL did not become ready");
  await node([require.resolve("prisma/build/index.js"), "migrate", "deploy"], resolve(root, "services/api"));
  const role = readFileSync(resolve(root, "services/api/tests/database-role.sql"), "utf8");
  docker(["exec", "-i", pg, "psql", "-U", "postgres", "-d", "worksphere_test", "-v", "ON_ERROR_STOP=1"], `${role}\nALTER ROLE worksphere_fixture_writer PASSWORD '${password}';`);
  if (process.argv.includes("--scheduler-smoke")) {
    const scheduler = node(["--import", "tsx", "services/api/src/reminder-scheduler.ts"], root, true);
    await pause(1500);
    if (scheduler.exitCode !== null) throw new Error("Reminder scheduler exited before shutdown");
    const exited = new Promise(done => scheduler.once("exit", done));
    scheduler.kill("SIGTERM");
    await Promise.race([exited, pause(10_000).then(() => { throw new Error("Reminder scheduler shutdown exceeded 10 seconds"); })]);
  } else if (process.argv.includes("--serve-api")) {
    const api = node(["--import", "tsx", "services/api/src/server.ts"], root, true);
    await ready("http://127.0.0.1:4400/health", api);
    console.log("Disposable API ready on loopback port 4400; press Ctrl+C to stop and remove its database and Redis containers.");
    await new Promise(done => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } else if (process.argv.includes("--integration")) {
    const integrationFile = process.argv.find(argument => argument.startsWith("--integration-file="))?.slice("--integration-file=".length);
    const integrationPool = process.argv.includes("--integration-pool=forks") ? "forks" : "threads";
    const reuseWorker = process.argv.includes("--integration-reuse-worker");
    if (integrationFile && !/^tests\/[a-z0-9-]+\.integration\.ts$/.test(integrationFile)) {
      throw new Error("Invalid integration test file");
    }
    if ((!integrationFile && !process.argv.includes("--analytics-only") && !process.argv.includes("--reminder-only")) ||
        integrationFile === "tests/attachments-rustfs.integration.ts") {
      await new Promise((done, fail) => {
        const probe = createServer();
        probe.once("error", () => fail(new Error(`Dedicated RustFS port unavailable: ${rustfsPort}`)));
        probe.listen(rustfsPort, "127.0.0.1", () => probe.close(done));
      });
      const access = `test${randomBytes(12).toString("hex")}`;
      const secret = randomBytes(32).toString("hex");
      const rustfs = `worksphere-e2e-rustfs-${suffix}`;
      env.OBJECT_STORAGE_PROVIDER = "rustfs";
      env.OBJECT_STORAGE_ENDPOINT = `http://127.0.0.1:${rustfsPort}`;
      env.OBJECT_STORAGE_REGION = "us-east-1";
      env.OBJECT_STORAGE_BUCKET = `worksphere-test-${suffix}`;
      env.OBJECT_STORAGE_ACCESS_KEY_ID = access;
      env.OBJECT_STORAGE_SECRET_ACCESS_KEY = secret;
      docker(["create", "--name", rustfs, "-p", `127.0.0.1:${rustfsPort}:9000`,
        "-e", `RUSTFS_ACCESS_KEY=${access}`, "-e", `RUSTFS_SECRET_KEY=${secret}`,
        "-e", "RUSTFS_CONSOLE_ENABLE=false", rustfsImage, "/data"]);
      containers.push(rustfs); docker(["start", rustfs]);
      let storageReady = false;
      for (let attempt = 0; attempt < 90; attempt++) {
        try { if ((await fetch(`${env.OBJECT_STORAGE_ENDPOINT}/health/ready`, { signal: AbortSignal.timeout(1000) })).ok) {
          storageReady = true; break;
        } } catch { /* startup */ }
        await pause(500);
      }
      if (!storageReady) throw new Error("Isolated RustFS did not become ready");
    }
    const analyticsOnly = process.argv.includes("--analytics-only");
    const analyticsName = process.argv.find(argument => argument.startsWith("--analytics-name="))?.slice("--analytics-name=".length);
    const reminderOnly = process.argv.includes("--reminder-only");
    const reminderName = process.argv.find(argument => argument.startsWith("--reminder-name="))?.slice("--reminder-name=".length);
    env.TEST_SUPABASE_INTEGRATION = integrationFile === "tests/attachments-supabase.integration.ts" ? "1" : "0";
    if (!analyticsOnly && !reminderOnly && (!integrationFile ||
        ["tests/email.integration.ts", "tests/identity-email.integration.ts", "tests/account-email-verification.integration.ts",
          "tests/password-recovery.integration.ts", "tests/account-settings.integration.ts"].includes(integrationFile))) {
      await startMailpit();
    }
    const vitest = resolve(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    const baseArgs = [vitest, "run", "--config", "vitest.database.config.ts", "--no-file-parallelism", "--maxWorkers=1", `--pool=${integrationPool}`,
      ...(reuseWorker ? ["--no-isolate"] : [])];
    await node([
      ...baseArgs,
      ...(analyticsOnly ? ["tests/analytics.integration.ts", "tests/analytics-processing.integration.ts"] : []),
      ...(analyticsName ? ["--testNamePattern", analyticsName] : []),
      ...(reminderOnly ? ["tests/reminder-scheduler.integration.ts", "tests/notification-worker.integration.ts"] : []),
      ...(integrationFile ? [integrationFile] : []),
      ...(reminderName ? ["--testNamePattern", reminderName] : []),
    ], resolve(root, "services/api"));
  } else if (identityJourney) {
    await startMailpit();
    const keyset = () => ({ currentVersion: "v1", versions: { v1: randomBytes(32).toString("base64url") } });
    Object.assign(env, {
      EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "worksphere@example.test", FRONTEND_ORIGIN: env.AUTH_TRUSTED_ORIGIN,
      MAILPIT_HOST: "127.0.0.1", MAILPIT_PORT: String(smtpPort), E2E_MAILPIT_HTTP_URL: `http://127.0.0.1:${httpPort}`,
      INVITATION_VERIFICATION_MODE: "email", INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1",
      INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify(keyset().versions),
      IDENTITY_EMAIL_ENABLED: "true", ACCOUNT_EMAIL_VERIFICATION_ENABLED: String(verificationJourney),
      REGISTRATION_ENABLED: String(registrationJourney), PASSWORD_RECOVERY_ENABLED: String(recoveryJourney),
      IDENTITY_EMAIL_KEYS: JSON.stringify({ fingerprints: keyset(), encryption: keyset() }),
      OBJECT_STORAGE_PROVIDER: "disabled", NEXT_TELEMETRY_DISABLED: "1",
    });
    if (recoveryJourney) {
      env.E2E_NEW_PASSWORD = randomBytes(24).toString("hex");
      await node(["--import", "tsx", "tests/e2e/seed-password-recovery.ts"]);
    }
    if (verificationJourney) await node(["--import", "tsx", "tests/e2e/seed.ts"]);
    const api = node(["--import", "tsx", "services/api/src/server.ts"], root, true);
    await ready("http://127.0.0.1:4400/health", api);
    await readyWorker("services/api/src/dispatcher.ts", '"component":"outbox-dispatcher","event":"worker.started"');
    await readyWorker("services/api/src/email-worker.ts", '"component":"email-worker","event":"worker.started"');
    const web = node([require.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "3400"], resolve(root, "apps/web"), true);
    await ready("http://127.0.0.1:3400/login", web);
    const journeys = [
      ...(registrationJourney ? ["registration"] : []),
      ...(recoveryJourney ? ["password-recovery"] : []),
      ...(verificationJourney ? ["account-email-verification"] : []),
    ];
    await node([require.resolve("@playwright/test/cli"), "test", ...journeys.map(journey => `tests/e2e/${journey}.spec.ts`),
      "--output", browserOutput ?? `test-results/${journeys[0]}-playwright`]);
  } else if (hostedInvitation) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(process.env.RESEND_TEST_RECIPIENT ?? "")) {
      throw new Error("Set RESEND_TEST_RECIPIENT to a controlled test inbox before hosted invitation verification.");
    }
    if (env.EMAIL_PROVIDER !== "resend" || env.OBJECT_STORAGE_PROVIDER !== "supabase" ||
        !env.RESEND_API_KEY || !env.RESEND_WEBHOOK_SIGNING_SECRET) {
      throw new Error("Hosted invitation verification requires configured Resend and Supabase providers.");
    }
    env.FRONTEND_ORIGIN = "http://127.0.0.1:3400";
    env.AUTH_TRUSTED_ORIGIN = "http://127.0.0.1:3400";
    await node(["--import", "tsx", "tests/e2e/seed.ts"]);
    const analytics = spawn(process.env.PYTHON ?? "python", ["tests/e2e_service.py"], {
      cwd: resolve(root, "services/analytics"), env, stdio: "inherit",
    });
    children.push(analytics);
    await ready("http://127.0.0.1:8000/ready", analytics);
    const api = node(["--import", "tsx", "services/api/src/server.ts"], root, true);
    await ready("http://127.0.0.1:4400/health", api);
    const workers = [
      await readyWorker("services/api/src/dispatcher.ts", "OUTBOX_DISPATCHER_STARTED"),
      await readyWorker("services/api/src/email-worker.ts", "EMAIL_WORKER_STARTED"),
      await readyWorker("services/api/src/webhook-worker.ts", "WEBHOOK_WORKER_STARTED"),
    ];
    const web = node([require.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "3400"], resolve(root, "apps/web"), true);
    await ready("http://127.0.0.1:3400/login", web);
    hostedStackReady = true;
    console.log(`Disposable hosted invitation stack is ready. Start the relay and a Cloudflare or ngrok tunnel, register ${webhookPath}, then paste the full public webhook URL here to preflight before sending.`);
    const publicUrl = validateWebhookUrl(await new Promise(done => process.stdin.once("data", data => done(data.toString()))));
    for (const worker of workers) if (worker.exitCode !== null) throw new Error("Required worker stopped before preflight.");
    await preflightWebhook(publicUrl);
    for (const worker of workers) if (worker.exitCode !== null) throw new Error("Required worker stopped before invitation dispatch.");
    console.log("Public webhook POST preflight received the API's expected HTTP 401; required workers are running.");
    await node([require.resolve("@playwright/test/cli"), "test", "tests/e2e/hosted-invitation.spec.ts",
      ...(browserOutput ? ["--output", browserOutput] : [])]);
  } else {
    await node(["--import", "tsx", "tests/e2e/seed.ts"]);
    const analytics = spawn(process.env.PYTHON ?? "python", ["tests/e2e_service.py"], {
      cwd: resolve(root, "services/analytics"), env, stdio: "inherit",
    });
    children.push(analytics);
    await ready("http://127.0.0.1:8000/ready", analytics);
    const api = node(["--import", "tsx", "services/api/src/server.ts"], root, true);
    await ready("http://127.0.0.1:4400/health", api);
    node(["--import", "tsx", "services/api/src/dispatcher.ts"], root, true);
    node(["--import", "tsx", "services/api/src/notification-worker.ts"], root, true);
    if (browserIntegrations) node(["--import", "tsx", "services/api/src/email-worker.ts"], root, true);
    node(["--import", "tsx", "services/api/src/analytics-dispatcher.ts"], root, true);
    node(["--import", "tsx", "services/api/src/analytics-worker.ts"], root, true);
    // Run the production build produced by npm run build:web.
    const web = node([require.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "3400"], resolve(root, "apps/web"), true);
    await ready("http://127.0.0.1:3400/login", web);
    if (process.argv.includes("--stream")) await node(["tests/e2e/stream.mjs"]);
    else {
      const e2eFile = process.argv.find(argument => argument.startsWith("--e2e-file="))?.slice("--e2e-file=".length);
      const e2eFiles = process.argv.find(argument => argument.startsWith("--e2e-files="))?.slice("--e2e-files=".length);
      const e2eName = process.argv.find(argument => argument.startsWith("--e2e-name="))?.slice("--e2e-name=".length);
      await node([
        require.resolve("@playwright/test/cli"), "test",
        ...(e2eFiles ? e2eFiles.split(",").map(file => `tests/e2e/${file}`) : e2eFile ? [`tests/e2e/${e2eFile}`] : []),
        ...(e2eName ? ["--grep", e2eName] : []),
        ...(browserOutput ? ["--output", browserOutput] : []),
      ]);
    }
  }
} catch (error) {
  console.error(error.message); process.exitCode = 1;
  if (hostedInvitation && hostedStackReady) {
    console.log("Hosted verification failed. Disposable diagnostic window: at most 60 seconds; press Ctrl+C to end early.");
    let stopWindow;
    let interrupted = false;
    const stopped = new Promise(done => { stopWindow = () => { interrupted = true; done(); }; });
    process.once("SIGINT", stopWindow); process.once("SIGTERM", stopWindow);
    const deadline = Date.now() + 60_000;
    try {
      while (!interrupted && Date.now() < deadline) {
        try { console.log("WEBHOOK_DIAGNOSTIC", JSON.stringify(await inspectDisposableWebhook(env.TEST_DATABASE_URL, postgresPort))); }
        catch { console.log("WEBHOOK_DIAGNOSTIC unavailable"); }
        const remaining = deadline - Date.now();
        if (remaining > 0) await Promise.race([pause(Math.min(15_000, remaining)), stopped]);
      }
    } finally { process.off("SIGINT", stopWindow); process.off("SIGTERM", stopWindow); }
  }
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null) {
      const exited = new Promise(done => child.once("exit", done));
      child.kill("SIGTERM");
      await Promise.race([exited, pause(3000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }
  for (const name of containers.reverse()) {
    try { docker(["rm", "-f", "-v", name]); }
    catch { console.error("Disposable container cleanup failed."); process.exitCode = 1; }
  }
}
