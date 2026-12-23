import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signUp } from "@synch/sync-testkit/account";
import { expect, it } from "bun:test";
import { startServer } from "@synch/sync-testkit/server";
import { Worker } from "./worker";
import { runSample } from "./runner";
import { createReport, options, root } from "../cli/main";
import { validateReport } from "../reporting/report";
import { scenarios, selectScenarios } from "../planning/profiles";

it("reaps a failed client worker and supports repeated disposal", async () => {
  const worker = new Worker();
  const pid = worker.processId;
  try {
    await expect(worker.call({ type: "sync" })).rejects.toThrow("not initialized");
  } finally {
    await worker.close();
  }
  await worker.close();
  expect(() => process.kill(pid, 0)).toThrow();
});
for (const runtime of ["self-host", "cloudflare"] as const)
  it(`closes ${runtime} server, releases its port and reaps its launcher`, async () => {
    const server = await startServer(runtime, root);
    expect((await fetch(`${server.baseUrl}/health`)).ok).toBe(true);
    await server.close();
    await server.close();
    await expect(
      fetch(`${server.baseUrl}/health`, { signal: AbortSignal.timeout(1000) }),
    ).rejects.toThrow();
    expect(() => process.kill(server.processId, 0)).toThrow();
  });
it("serves the prepared Cloudflare assets and starts each sample with an empty account database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-template-test-"));
  const template = join(directory, "template");
  try {
    for (let i = 0; i < 3; i++) {
      const server = await startServer("cloudflare", root, template);
      try {
        await signUp(server.baseUrl); // The same email must be available in every sample.
        const response = await fetch(new URL("/robots.txt", server.baseUrl));
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(
          await readFile(join(template, "assets/robots.txt"), "utf8"),
        );
      } finally {
        await server.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("records an interrupted sample as failed and permits a subsequent isolated run", async () => {
  const controller = new AbortController();
  controller.abort(new Error("intentional lifecycle verification"));
  const failed = await runSample(root, "self-host", scenarios[3], false, controller.signal);
  expect(failed.status).toBe("failed");
  expect(failed.metrics).toBeNull();
  const passed = await runSample(root, "self-host", scenarios[3], false);
  expect(passed.status).toBe("passed");
  expect(passed.metrics?.admissionGrants).toBeGreaterThan(0);
  expect(passed.metrics?.peakChargedBytes).toBeGreaterThan(0);
});

it("kills a timed-out sync worker while leaving the owned server available for cleanup", async () => {
  const { createVault } = await import("@synch/sync-testkit/account");

  const directory = await mkdtemp(join(tmpdir(), "synch-timeout-test-"));
  const server = await startServer("self-host", root);
  const worker = new Worker();
  try {
    const cookie = await signUp(server.baseUrl),
      vault = await createVault(server.baseUrl, cookie);
    await mkdir(join(directory, "vault"));
    await worker.call({
      type: "init",
      directory: join(directory, "vault"),
      baseUrl: server.baseUrl,
      cookie,
      vaultId: vault.id,
      key: [...vault.key],
    });
    await expect(
      worker.call({ type: "measure", scenario: { ...scenarios[3], pageDelayMs: 60_000 } }, 50),
    ).rejects.toThrow("timed out");
    await worker.close();
    expect(() => process.kill(worker.processId, 0)).toThrow();
    expect((await fetch(`${server.baseUrl}/health`)).ok).toBe(true);
  } finally {
    await worker.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const id of ["initial-notes-1k", "reopen-unchanged-10k"]) {
  it(`runs and verifies ${id} locally in an isolated worker`, async () => {
    const [scenario] = selectScenarios("reconcile", id);
    const sample = await runSample(root, "self-host", scenario, false);
    expect(sample.error).toBeNull();
    expect(sample.status).toBe("passed");
    expect(sample.policy).toBeNull();
    expect(sample.preparationPhasesMs?.server).toBeUndefined();
    const initial = id === "initial-notes-1k";
    expect(sample.metrics).toMatchObject({
      filesScanned: initial ? 1000 : 10000,
      filesQueuedForUpsert: initial ? 1000 : 0,
      filesQueuedForDelete: 0,
      readBytes: initial ? 4096000 : 0,
    });
    expect(sample.metrics?.totalMs).toBeGreaterThan(0);
    for (const key of ["preStatSumMs", "readSumMs", "digestSumMs", "postStatSumMs"] as const) {
      if (initial) expect(sample.metrics?.[key]).toBeGreaterThan(0);
      else expect(sample.metrics?.[key]).toBe(0);
    }
    expect(sample.metrics?.hashingMs).toBeDefined();
    expect(sample.metrics?.commitMs).toBeDefined();
  });
}

it("publishes foreground saves through the event source while draining a prepared backlog", async () => {
  const [priority] = selectScenarios("initial-latency");
  const sample = await runSample(
    root,
    "self-host",
    {
      ...priority,
      priorityEdits: 3,
      uploadDelayMs: 0,
      commitDelayMs: 0,
    },
    false,
  );
  expect(sample.status, String(sample.error)).toBe("passed");
  expect(sample.metrics).toMatchObject({ filesApplied: 1000, priorityEdits: 3 });
  expect(sample.metrics?.priorityEditP95Ms).toBeGreaterThan(0);
});

for (const runtime of ["self-host", "cloudflare"] as const) {
  it(`reopens independent ${runtime} clones of one encrypted seed`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "synch-seed-test-"));
    try {
      const sample = () =>
        runSample(
          root,
          runtime,
          scenarios[3],
          false,
          undefined,
          join(directory, "template"),
          "node-wasm",
          join(directory, "seeds"),
        );
      const first = await sample();
      expect(first.error).toBeNull();
      expect(first.preparationPhasesMs?.seed).toBeGreaterThan(0);
      expect(first.preparationPhasesMs?.snapshot).toBeGreaterThan(0);
      const second = await sample();
      expect(second.error).toBeNull();
      expect(second.preparationPhasesMs?.seed).toBeUndefined();
      for (const result of [first, second]) {
        expect(result.preparationPhasesMs?.restore).toBeGreaterThan(0);
        expect(result.status).toBe("passed");
        expect(result.metrics?.filesApplied).toBe(500);
        expect(result.wallMs).toBeGreaterThan(result.metrics!.totalMs);
        expect(result.fixture).toEqual(first.fixture);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const [workload, dataset, expected] of [
  ["initial-scan", "notes-10", { filesApplied: 0, readCalls: 10 }],
  ["reopen", "notes-10", { filesApplied: 0, readCalls: 0 }],
  ["single-push", "notes-10", { filesApplied: 1, uploadRequests: 1 }],
  ["watch-create", "notes-10", { filesApplied: 10 }],
  ["single-pull", "notes-10", { filesApplied: 1, downloadRequests: 1 }],
  ["offline", "notes-1k", { filesApplied: 100 }],
  ["move", "notes-1k", { filesApplied: 1000, uploadedBytes: 0 }],
  ["resume", "notes-1k", { filesApplied: 1000, interruptedAt: 333 }],
  ["priority", "mixed", { filesApplied: 241, priorityEdits: 20 }],
] as const) {
  it(`verifies planned ${workload} on a filesystem vault`, async () => {
    const config = options(["--backend", "wasm", "--workload", workload, "--dataset", dataset]);
    const report = await createReport(config);
    const group = report.scenarios[0];
    const sample = await runSample(root, report.runtime, group.scenario, false);
    expect(sample.error).toBeNull();
    expect(sample.status).toBe("passed");
    expect(sample.metrics).toMatchObject(expected);
    if (workload === "watch-create") {
      expect(sample.metrics!.watchMs).toBeGreaterThan(0);
      expect(sample.metrics!.firstUploadDispatchMs).toBeGreaterThanOrEqual(
        sample.metrics!.watchMs!,
      );
      expect(sample.metrics!.firstNoteCommitAckMs).toBeGreaterThanOrEqual(
        sample.metrics!.firstUploadDispatchMs!,
      );
    }
    if (workload === "single-push") {
      expect(sample.metrics!.firstUploadDispatchMs).toBeGreaterThan(0);
      expect(sample.metrics!.lastUploadDispatchMs).toBe(sample.metrics!.firstUploadDispatchMs);
      expect(sample.metrics!.uploadDispatchGapMaxMs).toBeNull();
    }
    if (workload === "resume") expect(sample.metrics!.resumeToFirstFileMs).toBeGreaterThan(0);
    if (group.scenario.operation !== "reconcile") {
      expect(sample.metrics!.storeTransactions).toBeGreaterThan(0);
      expect(sample.metrics!.statCalls).toBeDefined();
    }
    group.samples.push(sample);
    validateReport(report);
  });
}

it("verifies the source and Wasm client after a foreground edit during initial pull", async () => {
  const config = options([
    "--backend",
    "wasm",
    "--workload",
    "initial-edit",
    "--dataset",
    "notes-10",
  ]);
  const report = await createReport(config);
  const group = report.scenarios[0];
  const sample = await runSample(
    root,
    report.runtime,
    group.scenario,
    false,
    undefined,
    undefined,
    group.client,
  );
  expect(sample.error).toBeNull();
  expect(sample.metrics?.foregroundAt).toBe(1);
  expect(sample.metrics?.uploadRequests).toBe(1);
  expect(sample.metrics?.commitRequests).toBe(1);
  expect(sample.metrics?.filesApplied).toBe(10);
  group.samples.push(sample);
  validateReport(report);
});
