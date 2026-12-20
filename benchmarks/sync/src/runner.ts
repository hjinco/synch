import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { FilesystemVault } from "./vault";
import { materialize, verifyVault } from "./fixtures";
import { Worker } from "./worker";
import { smokeIds, type Client, type Scenario, type Runtime } from "./profiles";
import type { PreparationTimings, Sample } from "./report";

/** One server, store, and client process per sample. Seeding clients stay separate. */
export async function runSample(
  root: string,
  runtime: Runtime,
  scenario: Scenario,
  rehearsal: boolean,
  signal?: AbortSignal,
  template?: string,
  measuredClient: Client = "node-wasm",
): Promise<Sample> {
  const directory = await mkdtemp(join(tmpdir(), "synch-benchmark-"));
  const workers = new Set<Worker>();
  let server: TestServer | undefined;
  let shutdown: Promise<void> | undefined;
  const close = () =>
    (shutdown ??= (async () => {
      await Promise.allSettled([...workers].map((w) => w.close()));
      await server?.close();
    })());
  const aborted = () => {
    void close();
  };
  signal?.addEventListener("abort", aborted, { once: true });
  const started = performance.now();
  const preparationPhasesMs: PreparationTimings = {};
  let phaseStart = started;
  function finishPhase(phase: keyof PreparationTimings) {
    const end = performance.now();
    preparationPhasesMs[phase] = end - phaseStart;
    phaseStart = end;
  }
  let measured = false;
  let verificationStart: number | undefined;
  const sample: Sample = {
    rehearsal,
    status: "failed",
    preparationPhasesMs,
    preparationMs: 0,
    verificationMs: 0,
    metrics: null,
    error: null,
    fixture: null,
    policy: null,
  };
  try {
    signal?.throwIfAborted();
    if (scenario.operation === "reconcile") {
      if (runtime !== "self-host" || measuredClient !== "node-wasm")
        throw new Error("Reconcile requires Node/Wasm");
      const fixture = await materialize(scenario.fixture, directory);
      finishPhase("fixture");
      const files = fixture.entries.length;
      const changedBytes = scenario.fixture === "reopen-unchanged-10k" ? 0 : fixture.bytes;
      sample.fixture = {
        fingerprint: fixture.fingerprint,
        files,
        bytes: fixture.bytes,
        changedBytes,
      };
      signal?.throwIfAborted();
      const worker = new Worker();
      workers.add(worker);
      type Result = Awaited<ReturnType<typeof import("./reconcile").measureReconcile>>;
      const { preparationMs, verificationMs, ...metrics } = await worker.call<Result>({
        type: "reconcile",
        directory,
        fixture,
        widths: scenario.widths,
      });
      measured = true;
      sample.preparationMs = preparationPhasesMs.fixture! + preparationMs;
      const seconds = metrics.totalMs / 1000;
      sample.metrics = {
        ...metrics,
        filesPerSec: files / seconds,
        effectiveMiBPerSec: metrics.readBytes / 1024 ** 2 / seconds,
      };
      verificationStart = performance.now();
      await verifyVault(fixture, new FilesystemVault(directory), false);
      signal?.throwIfAborted();
      sample.verificationMs = verificationMs + performance.now() - verificationStart;
      sample.status = "passed";
      return sample;
    }
    server = await startServer(runtime, root, template);
    finishPhase("server");
    signal?.throwIfAborted();
    const { cookie, bearer } = await signUpSession(server.baseUrl);
    const remote = await createVault(server.baseUrl, cookie);
    finishPhase("accountAndVault");
    const populatedVault = scenario.operation === "push" ? "client" : "seed";
    const fixture = await materialize(scenario.fixture, join(directory, populatedVault));
    sample.fixture = {
      fingerprint: fixture.fingerprint,
      files: fixture.entries.length,
      bytes: fixture.bytes,
      changedBytes:
        scenario.operation === "incremental"
          ? fixture.entries.filter((e) => e.changed).reduce((n, e) => n + e.size, 0)
          : fixture.bytes,
    };
    finishPhase("fixture");
    const makeWorker = async (name: string) => {
      signal?.throwIfAborted();
      const vaultDirectory = join(directory, name);
      await mkdir(vaultDirectory, { recursive: true });
      const native = name === "client" && measuredClient === "rust-native";
      if (native && !bearer) throw new Error("Server did not issue a native session token");
      const worker = new Worker(native ? root : undefined);
      workers.add(worker);
      const session = await worker.call<{ policy: NonNullable<Sample["policy"]> }>({
        type: "init",
        directory: vaultDirectory,
        baseUrl: server!.baseUrl,
        vaultId: remote.id,
        ...(native
          ? { token: bearer!, key: [...(await remote.unlock())] }
          : { cookie, key: [...remote.key] }),
      });
      if (!session.policy) throw new Error("Server did not advertise policy");
      sample.policy = session.policy;
      // Account for authenticated-encryption overhead and incremental history conservatively.
      const bytesNeeded =
        fixture.bytes * (scenario.operation === "incremental" ? 2 : 1) +
        fixture.entries.length * 1024;
      if (session.policy.storageLimitBytes > 0 && bytesNeeded > session.policy.storageLimitBytes)
        throw new Error("Fixture exceeds advertised server policy");
      return worker;
    };
    let seed: Worker | undefined;
    let targetCursor = 0;
    if (scenario.operation !== "push") {
      seed = await makeWorker("seed");
      await seed.call({ type: "queue", paths: fixture.entries.map((e) => e.path) });
      targetCursor = await seed.call<number>({ type: "sync" });
      if (scenario.operation !== "incremental") {
        await seed.close();
        workers.delete(seed);
      }
      finishPhase("seed");
    }
    const client = await makeWorker("client");
    finishPhase("clientConnect");
    if (scenario.operation === "push") {
      await client.call({ type: "queue", paths: fixture.entries.map((e) => e.path) });
      finishPhase("clientQueue");
    }
    if (scenario.operation === "incremental") {
      await client.call({ type: "sync" });
      targetCursor = await seed!.call<number>({ type: "change", fixture });
      await seed!.close();
      workers.delete(seed!);
      finishPhase("incrementalSetup");
    }
    signal?.throwIfAborted();
    sample.preparationMs = performance.now() - started;
    measured = true;
    const result = await client.call<{
      metrics: NonNullable<Sample["metrics"]>;
      cursor: number;
      error?: string;
    }>({ type: "measure", scenario });
    sample.metrics = {
      ...result.metrics,
      effectiveMiBPerSec: sample.fixture.changedBytes / 1024 ** 2 / (result.metrics.totalMs / 1000),
    };
    if (result.error) throw new Error(result.error);
    verificationStart = performance.now();
    targetCursor = scenario.operation === "push" ? result.cursor : targetCursor;
    if (result.cursor !== targetCursor)
      throw new Error("Measured client did not reach the seeded target");
    if (
      result.metrics.filesApplied !==
      (scenario.operation === "incremental"
        ? fixture.entries.filter((e) => e.changed).length
        : fixture.entries.length)
    )
      throw new Error("Missing file completion observations");
    if (smokeIds.includes(scenario.id)) {
      const first =
        result.metrics[
          scenario.operation === "push" ? "firstNoteCommitAckMs" : "firstNoteAppliedMs"
        ];
      if (
        typeof first !== "number" ||
        !Number.isFinite(first) ||
        first < 0 ||
        first > result.metrics.totalMs
      )
        throw new Error("Missing first note observation");
    }
    await verifyVault(
      fixture,
      new FilesystemVault(join(directory, "client")),
      scenario.operation === "incremental",
      measuredClient === "rust-native",
    );
    await client.call({ type: "verify", targetCursor });
    if (scenario.operation === "push") {
      const receiver = await makeWorker("verifier");
      await receiver.call({ type: "sync" });
      await verifyVault(fixture, new FilesystemVault(join(directory, "verifier")), false);
      await receiver.call({ type: "verify", targetCursor });
    }
    sample.verificationMs = performance.now() - verificationStart;
    sample.status = "passed";
  } catch (error) {
    sample.error = String(error).slice(0, 2000);
    if (verificationStart !== undefined)
      sample.verificationMs = performance.now() - verificationStart;
    if (!measured) sample.preparationMs = performance.now() - started;
  } finally {
    signal?.removeEventListener("abort", aborted);
    try {
      await close();
    } catch (error) {
      sample.status = "failed";
      sample.error = `Cleanup failed: ${String(error)}`;
    }
    // A server may have finished starting after cancellation began.
    if (signal?.aborted) await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
  return sample;
}
