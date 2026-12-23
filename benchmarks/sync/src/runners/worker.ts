import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { Command } from "./sample-worker";

export class Worker {
  private readonly child: ChildProcess;
  get processId() {
    return this.child.pid!;
  }
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  constructor(
    nativeRoot?: string,
    private readonly timeoutMs = 300_000,
  ) {
    if (nativeRoot) {
      const name =
        process.platform === "win32" ? "sync-benchmark-worker.exe" : "sync-benchmark-worker";
      this.child = spawn(join(nativeRoot, "target", "release", "examples", name), [], {
        stdio: "pipe",
      });
      createInterface({ input: this.child.stdout! }).on("line", (line) => {
        try {
          this.receive(JSON.parse(line));
        } catch {
          this.fail(new Error("Invalid native worker response"));
        }
      });
      this.child.stdin!.on("error", (error) => this.fail(error));
    } else {
      this.child = fork(fileURLToPath(new URL("sample-worker.ts", import.meta.url)), [], {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        // Keep the node-wasm measurement on Node regardless of the runner.
        execPath: "node",
        execArgv: ["--import", "tsx", "--import", "./src/runners/wasm.mjs"],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      this.child.on("message", (message) => this.receive(message));
      this.child.stdout?.resume();
    }
    this.child.stderr?.resume();
    this.child.on("error", (error) => this.fail(error));
    this.child.on("close", (code, signal) =>
      this.fail(new Error(`Client worker exited: ${signal ?? code}`)),
    );
  }
  private receive(message: unknown) {
    if (
      !message ||
      typeof message !== "object" ||
      !("id" in message) ||
      typeof message.id !== "number"
    )
      return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if ("error" in message && typeof message.error === "string")
      waiter.reject(new Error(message.error));
    else waiter.resolve("value" in message ? message.value : undefined);
  }
  private fail(error: Error) {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
  async call<T = void>(
    command:
      | Command
      | {
          type: "init";
          directory: string;
          baseUrl: string;
          vaultId: string;
          token: string;
          key: number[];
        },
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    if (!this.child.connected && !this.child.stdin?.writable)
      throw new Error("Client worker disconnected");
    const id = ++this.nextId;
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await new Promise<T>((resolve, reject) => {
        // The command and reply are paired by the parent-owned request id.
        this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
        timer = setTimeout(() => {
          this.pending.delete(id);
          this.child.kill("SIGKILL");
          reject(new Error(`Client ${command.type} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const sent = (error?: Error | null) => {
          if (error) this.fail(error);
        };
        if (this.child.stdin) this.child.stdin.write(JSON.stringify({ id, command }) + "\n", sent);
        else this.child.send({ id, command }, sent);
      });
    } finally {
      clearTimeout(timer!);
    }
  }
  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    try {
      await this.call({ type: "close" }, 5_000);
    } catch {
      /* Always reap even if client disposal failed. */
    }
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, "exit");
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
}
