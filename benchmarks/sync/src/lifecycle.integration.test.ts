import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signUp } from "@synch/sync-testkit/account";
import { expect, it } from "bun:test";
import { startServer } from "@synch/sync-testkit/server";
import { Worker } from "./worker";
import { runSample } from "./runner";
import { root } from "./cli";
import { scenarios, selectScenarios } from "./profiles";

it("reaps a failed client worker and supports repeated disposal", async () => {
  const worker = new Worker();
  const pid = worker.processId;
  try { await expect(worker.call({ type: "sync" })).rejects.toThrow("not initialized"); }
  finally { await worker.close(); }
  await worker.close();
  expect(() => process.kill(pid, 0)).toThrow();
});
for (const runtime of ["self-host", "cloudflare"] as const) it(`closes ${runtime} server, releases its port and reaps its launcher`, async () => {
  const server = await startServer(runtime, root);
  expect((await fetch(`${server.baseUrl}/health`)).ok).toBe(true);
  await server.close();
  await server.close();
  await expect(fetch(`${server.baseUrl}/health`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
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
        expect(await response.text()).toBe(await readFile(join(template, "assets/robots.txt"), "utf8"));
      } finally { await server.close(); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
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
    const cookie = await signUp(server.baseUrl), vault = await createVault(server.baseUrl, cookie);
    await mkdir(join(directory, "vault"));
    await worker.call({ type: "init", directory: join(directory, "vault"), baseUrl: server.baseUrl, cookie, vaultId: vault.id, key: [...vault.key] });
    await expect(worker.call({ type: "measure", scenario: { ...scenarios[3], pageDelayMs: 60_000 } }, 50)).rejects.toThrow("timed out");
    await worker.close();
    expect(() => process.kill(worker.processId, 0)).toThrow();
    expect((await fetch(`${server.baseUrl}/health`)).ok).toBe(true);
  } finally { await worker.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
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
  const sample = await runSample(root, "self-host", {
    ...priority, priorityEdits: 3, uploadDelayMs: 0, commitDelayMs: 0,
  }, false);
  expect(sample.status, String(sample.error)).toBe("passed");
  expect(sample.metrics).toMatchObject({ filesApplied: 1000, priorityEdits: 3 });
  expect(sample.metrics?.priorityEditP95Ms).toBeGreaterThan(0);
});
