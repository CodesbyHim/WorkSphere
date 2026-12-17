import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

export async function startWorker(script: string, cwd: string, env: NodeJS.ProcessEnv, marker: string) {
  const child = spawn(process.execPath, ["--import", "tsx", script],
    { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const deadline = setTimeout(() => finish(new Error(`Worker did not become ready: ${marker}`)), 10_000);
      const exited = (code: number | null, signal: NodeJS.Signals | null) =>
        finish(new Error(`Worker exited before readiness: ${marker} (exit ${code ?? signal ?? "unknown"})`));
      const failed = () => finish(new Error(`Worker could not start: ${marker}`));
      function finish(error?: Error) {
        clearTimeout(deadline);
        child.off("exit", exited);
        child.off("error", failed);
        child.stdout?.off("data", received);
        if (error) reject(error);
        else resolve();
      }
      function received(chunk: Buffer) {
        output = (output + chunk.toString()).slice(-256);
        if (output.includes(marker)) finish();
      }
      child.once("exit", exited);
      child.once("error", failed);
      child.stdout?.on("data", received);
    });
    return child;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

export async function stopWorker(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}
