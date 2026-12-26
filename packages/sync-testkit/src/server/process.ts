import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";

function signalTree(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === "string") throw new Error("Missing listening address");
  return address.port;
}

const shutdownGraceMs = 5_000;
function terminate(child: ChildProcess, graceMs: number) {
  signalTree(child, "SIGTERM");
  return setTimeout(() => signalTree(child, "SIGKILL"), graceMs);
}

export async function waitForCommand(child: ChildProcess, timeoutMs: number, graceMs = shutdownGraceMs) {
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => { killTimer = terminate(child, graceMs); }, timeoutMs);
  try {
    const [code] = await once(child, "exit");
    if (killTimer) throw new Error(`Command timed out after ${timeoutMs}ms`);
    return code as number | null;
  } finally {
    clearTimeout(deadline);
    clearTimeout(killTimer);
  }
}

export function createLauncher(directory: string, baseUrl: string) {
  let output = "";
  let child: ChildProcess | undefined;
  // Do not inherit production credentials or local .env/.dev.vars files.
  const env = {
    PATH: process.env.PATH, XDG_CONFIG_HOME: directory, TMPDIR: process.env.TMPDIR,
    CI: "true", WRANGLER_SEND_METRICS: "false",
  };

  function appendLog(chunk: Buffer) {
    output = (output + chunk.toString()).slice(-64 * 1024);
  }

  function launch(command: string, args: string[], extra: Record<string, string> = {}) {
    const launched = spawn(command, args, {
      cwd: directory, env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    launched.stdout.on("data", appendLog);
    launched.stderr.on("data", appendLog);
    child = launched;
    return launched;
  }

  async function stop() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      const timer = terminate(child, shutdownGraceMs);
      try { await exited; } finally { clearTimeout(timer); }
    }
  }

  async function serve(command: string, args: string[], extra?: Record<string, string>) {
    const child = launch(command, args, extra);
    const deadline = Date.now() + 60_000;
    let spawnError: Error | undefined;
    child.on("error", error => { spawnError = error; });
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Server exited: ${output}`);
      const healthy = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) })
        .then(response => response.ok, () => false);
      if (healthy) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Server readiness timed out: ${output}`);
  }

  return {
    launch, serve, stop, logs: () => output,
    get processId() {
      if (!child?.pid) throw new Error("Server has no process");
      return child.pid;
    },
  };
}

export interface ServerContext {
  checkoutRoot: string;
  directory: string;
  baseUrl: string;
  port: number;
  vars: Record<string, string>;
  launcher: ReturnType<typeof createLauncher>;
}
