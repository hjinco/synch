import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestServer } from "@synch/sync-testkit/server";
import { simulate, type Artifacts } from "./simulation";
import { Snapshot } from "./snapshot";
import { FilesystemVault } from "./vault";
import { changedFiles } from "../planning/plans";
import { recipe } from "../../../../simulation/scenarios/catalog.ts";
import { materialize, movedPath, verifyVault } from "./fixtures";
import { Worker } from "./worker";
import {
  isSchedulingScenario,
  smokeIds,
  workerTimeoutMs,
  type Client,
  type Scenario,
  type Runtime,
} from "../planning/profiles";
import type { PreparationTimings, Sample } from "../reporting/report";

/** One server, store, and client process per sample. Seeding clients stay separate. */
export async function runSample(
  root: string,
  runtime: Runtime,
  scenario: Scenario,
  rehearsal: boolean,
  signal?: AbortSignal,
  template?: string,
  measuredClient: Client = "node-wasm",
  snapshots?: string,
  artifacts?: Artifacts,
): Promise<Sample> {
  if (runtime === "simulation" && measuredClient === "simulation")
    return simulate(root, scenario, rehearsal, signal, artifacts);
  if (runtime === "simulation" || measuredClient === "simulation")
    throw new Error("Mismatched simulation client and server");
  const started = performance.now();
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
    const workload = scenario.plan?.workload;
    const spec = recipe(scenario);
    const foreground = spec?.expect === "foreground";
    if (spec && !spec.clients.includes(measuredClient))
      throw new Error("Unsupported client for scenario");
    if (scenario.operation === "reconcile") {
      if (measuredClient !== "node-wasm") throw new Error("Reconcile requires Node/Wasm");
      const fixture = await materialize(scenario.fixture, directory);
      finishPhase("fixture");
      const files = fixture.entries.length;
      const reopen = scenario.fixture === "reopen-unchanged-10k" || workload === "reopen";
      const changedBytes = reopen ? 0 : fixture.bytes;
      sample.fixture = {
        fingerprint: fixture.fingerprint,
        files,
        bytes: fixture.bytes,
        changedBytes,
      };
      signal?.throwIfAborted();
      const worker = new Worker();
      workers.add(worker);
      type Result = Awaited<ReturnType<typeof import("../measurement/reconcile").measureReconcile>>;
      const { preparationMs, verificationMs, ...metrics } = await worker.call<Result>({
        type: "reconcile",
        directory,
        fixture,
        widths: scenario.widths,
        reopen,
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
    const { startServer } = await import("@synch/sync-testkit/server");
    const { createVault, signUpSession, signInSession, openVault } =
      await import("@synch/sync-testkit/account");
    const snapshot =
      snapshots && !foreground && scenario.operation === "pull"
        ? new Snapshot(snapshots, runtime, scenario)
        : undefined;
    const saved = await snapshot?.load();
    const populatedVault = scenario.operation === "push" ? "client" : "seed";
    const fixture = await materialize(
      scenario,
      saved ? undefined : join(directory, populatedVault),
    );
    if (saved && saved.fingerprint !== fixture.fingerprint)
      throw new Error("Incompatible snapshot fixture");
    const changed = fixture.entries.filter((e) => e.changed);
    const edits = spec?.setup === "local-edit" || spec?.setup === "move";
    const incremental = scenario.operation === "incremental" || edits;
    const expectedCount = incremental ? changed.length : fixture.entries.length;
    if (workload && expectedCount !== changedFiles(scenario, fixture.entries.length))
      throw new Error("Invalid change set");
    sample.fixture = {
      fingerprint: fixture.fingerprint,
      files: fixture.entries.length,
      bytes: fixture.bytes,
      changedBytes: incremental ? changed.reduce((n, e) => n + e.size, 0) : fixture.bytes,
    };
    finishPhase("fixture");
    const restore = async (vaultId: string) => {
      signal?.throwIfAborted();
      server = await startServer(runtime, root, template, snapshot!.state);
      signal?.throwIfAborted();
      const session = await signInSession(server.baseUrl);
      const remote = await openVault(server.baseUrl, session.cookie, vaultId);
      finishPhase("restore");
      return { ...session, remote };
    };
    const fresh = async () => {
      server = await startServer(runtime, root, template);
      finishPhase("server");
      signal?.throwIfAborted();
      const session = await signUpSession(server.baseUrl);
      const remote = await createVault(server.baseUrl, session.cookie);
      finishPhase("accountAndVault");
      return { ...session, remote };
    };
    let { cookie, bearer, remote } = saved ? await restore(saved.vaultId) : await fresh();
    const makeWorker = async (name: string) => {
      signal?.throwIfAborted();
      const vaultDirectory = join(directory, name);
      await mkdir(vaultDirectory, { recursive: true });
      const native = name === "client" && measuredClient === "rust-native";
      if (native && !bearer) throw new Error("Server did not issue a native session token");
      const worker = new Worker(native ? root : undefined, workerTimeoutMs(scenario));
      workers.add(worker);
      const session = await worker.call<{ policy: NonNullable<Sample["policy"]> }>({
        type: "init",
        indexed: !!scenario.plan || scenario.fixture.startsWith("initial-"),
        directory: vaultDirectory,
        baseUrl: server!.baseUrl,
        vaultId: remote.id,
        ...(name === "client" && !native && scenario.plan
          ? { memoryMiB: scenario.plan.memoryMiB }
          : {}),
        ...(name === "client" && isSchedulingScenario(scenario.id) ? { measureHttp: true } : {}),
        ...(name === "client" && scenario.localWork ? { localWork: scenario.localWork } : {}),
        ...(native
          ? { token: bearer!, key: [...(await remote.unlock())] }
          : { cookie, key: [...remote.key] }),
      });
      if (!session.policy) throw new Error("Server did not advertise policy");
      sample.policy = session.policy;
      // Account for authenticated-encryption overhead and incremental history conservatively.
      const bytesNeeded =
        fixture.bytes +
        (incremental && workload !== "move" ? sample.fixture!.changedBytes : 0) +
        fixture.entries.length * 1024;
      if (session.policy.storageLimitBytes > 0 && bytesNeeded > session.policy.storageLimitBytes)
        throw new Error("Fixture exceeds advertised server policy");
      return worker;
    };
    let seed: Worker | undefined;
    let seedIdentities: string | undefined;
    let targetCursor = saved?.targetCursor ?? 0;
    if (!saved && scenario.operation !== "push") {
      seed = await makeWorker("seed");
      await seed.call({ type: "queue", paths: fixture.entries.map((e) => e.path) });
      targetCursor = await seed.call<number>({ type: "sync" });
      if (foreground)
        seedIdentities = await seed.call<string>({
          type: "verify",
          targetCursor,
          expected: fixture,
        });
      else if (scenario.operation !== "incremental") {
        await seed.close();
        workers.delete(seed);
      }
      finishPhase("seed");
      if (snapshot) {
        // The first timed sample uses a clone too, with a fresh session.
        signal?.throwIfAborted();
        await snapshot.publish(server!, {
          vaultId: remote.id,
          targetCursor,
          fingerprint: fixture.fingerprint,
        });
        await server!.close();
        finishPhase("snapshot");
        ({ cookie, bearer, remote } = await restore(remote.id));
      }
    }
    const client = await makeWorker("client");
    finishPhase("clientConnect");
    if (scenario.operation === "push" && spec?.setup !== "populate") {
      await client.call({
        type: "queue",
        paths: fixture.entries.map((e) => e.path),
        priorityEdits: scenario.priorityEdits,
      });
      finishPhase("clientQueue");
      if (edits) {
        await client.call({
          type: "edits",
          changes: { ...fixture, entries: changed },
          move: workload === "move",
        });
        finishPhase("incrementalSetup");
      }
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
      foregroundIndex?: number;
      error?: string;
    }>({
      type: "measure",
      scenario,
      ...(measuredClient === "rust-native" && spec ? { actions: spec.measure } : {}),
      ...(edits ? { paths: changed.map((e) => e.path) } : {}),
      ...(spec?.measure[0] === "watch-create" ? { paths: fixture.entries.map((e) => e.path) } : {}),
      ...(spec?.trigger === "one-third" ? { files: fixture.entries.length } : {}),
    });
    const seconds = result.metrics.totalMs / 1000;
    sample.metrics = {
      ...result.metrics,
      effectiveMiBPerSec: sample.fixture.changedBytes / 1024 ** 2 / seconds,
      filesPerSec: result.metrics.filesApplied / seconds,
      scanAndTransferMs: (result.metrics.scanMs ?? 0) + result.metrics.totalMs,
    };
    if (result.error) throw new Error(result.error);
    verificationStart = performance.now();
    if (foreground) {
      const index = result.foregroundIndex;
      if (
        index === undefined ||
        !Number.isSafeInteger(index) ||
        !fixture.entries[index] ||
        result.metrics.uploadRequests !== 1 ||
        result.metrics.commitRequests !== 1
      )
        throw new Error("Missing foreground publication");
      fixture.entries[index].changed = true;
      targetCursor++;
    } else if (scenario.operation === "push") targetCursor = result.cursor;
    if (result.cursor !== targetCursor)
      throw new Error("Measured client did not reach the seeded target");
    if (result.metrics.filesApplied !== expectedCount)
      throw new Error(
        `Expected ${expectedCount} file completions, got ${result.metrics.filesApplied}`,
      );
    if (workload === "move" && result.metrics.uploadedBytes !== 0)
      throw new Error("Move retransmitted content");
    if (workload === "single-push" && result.metrics.uploadRequests !== 1)
      throw new Error("Unexpected uploads for a single edit");
    if (workload === "single-pull" && result.metrics.downloadRequests !== 1)
      throw new Error("Unexpected downloads for a single edit");
    if (scenario.priorityEdits && result.metrics.priorityEdits !== scenario.priorityEdits)
      throw new Error("Missing foreground completions");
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
    if (workload === "move") for (const entry of changed) entry.path = movedPath(entry.path);
    const edited = foreground || (incremental && workload !== "move");
    await verifyVault(
      fixture,
      new FilesystemVault(join(directory, "client")),
      edited,
      measuredClient === "rust-native",
    );
    if (foreground) {
      const check = async (worker: Worker) => {
        const identities = await worker.call<string>({
          type: "verify",
          targetCursor,
          expected: fixture,
        });
        if (!seedIdentities || seedIdentities !== identities)
          throw new Error("Foreground edit changed identity");
      };
      await check(client);
      // This single observer pull is part of verification. The measured
      // client must already have converged when its timer stops.
      await seed!.call({ type: "sync" });
      await check(seed!);
      await verifyVault(fixture, new FilesystemVault(join(directory, "seed")), true);
    } else await client.call({ type: "verify", targetCursor });
    if (spec ? spec.devices.includes("receiver") : scenario.operation === "push") {
      const receiver = await makeWorker("verifier");
      await receiver.call({ type: "sync" });
      await verifyVault(fixture, new FilesystemVault(join(directory, "verifier")), edited);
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
    sample.wallMs = performance.now() - started;
  }
  return sample;
}
