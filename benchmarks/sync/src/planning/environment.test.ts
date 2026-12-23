import { expect, it } from "bun:test";
import {
  fingerprint,
  loadProfile,
  parseProfile,
  workerEnvironment,
} from "../../../../simulation/config/environment.ts";

it("normalizes legacy units and equivalent profiles before fingerprinting", () => {
  const mobile = loadProfile("low-end-mobile");
  expect(loadProfile("benchmarks/sync/environments/mobile.json")).toEqual(
    loadProfile("simulation/environments/mobile.json"),
  );
  const reordered = parseProfile({
    memoryMiB: 128,
    disk: { bandwidthMiBps: 40, writeMs: 8, statMs: 0.5, readMs: 4 },
    version: 1,
    network: "mobile",
  });
  expect(fingerprint(reordered)).toBe(fingerprint(mobile));
  expect(workerEnvironment(mobile)).toEqual({
    rttMs: 120,
    links: [{ afterMs: 0, upload: 2 << 20, download: 10 << 20 }],
    statMs: 0.5,
    readMs: 4,
    writeMs: 8,
    diskBytesPerSecond: 40 << 20,
  });
  expect(workerEnvironment(loadProfile("unstable")).links[1]).toEqual({
    afterMs: 1000,
    upload: 524288,
    download: 524288,
  });
  expect(loadProfile("desktop").memoryMiB).toBe(512);
});

it("rejects malformed units, names, rates, budgets and ambiguous schedules", () => {
  const profile = loadProfile("desktop");
  const { network, disk } = profile;
  const [link] = network.links;
  for (const patch of [
    { version: 0 },
    { version: "1" },
    { path: "vault" },
    { memoryMiB: 31 },
    { memoryMiB: null },
    { memoryMiB: 32.5 },
    { memoryMiB: 1025 },
    { network: "constructor" },
    { disk: "__proto__" },
    ...[
      { rttMs: -1 },
      { rttMs: Infinity },
      { rttMs: "1ms" },
      { links: [] },
      { links: [link, link] },
      { links: [{ ...link, afterMs: 1 }] },
      { links: [link, { ...link, afterMs: 1.5 }] },
      { links: [{ ...link, uploadMiBps: 0 }] },
      { links: [{ ...link, downloadMiBps: NaN }] },
      { links: [{ ...link, downloadMbps: 10 }] },
      { links: Array.from({ length: 257 }, () => link) },
    ].map((p) => ({ network: { ...network, ...p } })),
    ...[
      { statMs: -1 },
      { writeMs: null },
      { readMs: NaN },
      { bandwidthMiBps: 0 },
      { bandwidthMiBps: 1e-10 },
      { bandwidthMbps: 40 },
    ].map((p) => ({ disk: { ...disk, ...p } })),
  ])
    expect(() => parseProfile({ ...profile, ...patch })).toThrow();
  expect(() => loadProfile("constructor")).toThrow();
});

it("resolves custom input with existing CLI overrides and preserves legacy selections", async () => {
  const { options } = await import("../cli/main");
  const { environment } = await import("./plans");
  const args = ["--workload", "single-push"];
  const original = options(args).groups[0].scenario;
  expect(options([...args, "--env", "desktop"]).groups[0].scenario).toEqual(original);
  const plan = options([...args, "--env", "low-end-mobile", "--disk", "fast", "--memory-mib", "96"])
    .groups[0].scenario.plan!;
  expect(plan).toMatchObject({ network: "mobile", disk: "fast", memoryMiB: 96 });
  expect(environment(plan)).toMatchObject({ rttMs: 120, statMs: 0.05 });
  expect(plan.profile!.memoryMiB).toBe(96);
  for (const backend of ["wasm", "native"])
    expect(() => options(["--backend", backend, "--env", "desktop", ...args])).toThrow();
});

it("replays seeded jitter and requires an explicit reconnection after an outage", async () => {
  const { options } = await import("../cli/main");
  const file = "simulation/environments/handoff.json";
  const base = loadProfile(file);
  expect(workerEnvironment(base)).toMatchObject({ seed: 7, jitterMs: 12 });
  const scenario = options(["--env", file, "--workload", "initial-pull", "--seed", "21"]).groups[0]
    .scenario;
  expect(scenario.plan?.profile?.seed).toBe(21);
  for (const invalid of ["", " ", "0x10", "-1", "2.5", "4294967296"]) {
    expect(() => options(["--workload", "initial-pull", "--seed", invalid])).toThrow();
  }
  expect(scenario.plan?.profileFingerprint).not.toBe(fingerprint(base));
  const { links } = base.network;
  for (const patch of [
    { seed: -1 },
    { seed: 2 ** 32 },
    { seed: 0.1 },
    { network: { ...base.network, jitterMs: -1 } },
    { network: { ...base.network, links: links.slice(0, 2) } },
    { network: { ...base.network, links: [{ ...links[0], offline: true }, links[2]] } },
    { network: { ...base.network, links: [{ ...links[0], rttMs: -1 }] } },
  ])
    expect(() => parseProfile({ ...base, ...patch })).toThrow();
});

it("prices asymmetric disk work and validates queue and IOPS limits", () => {
  const profile = loadProfile("local");
  const disk = { ...profile.disk, readMiBps: 90, writeMiBps: 15, queueDepth: 2, iops: 1500 };
  expect(workerEnvironment(parseProfile({ ...profile, disk })).diskModel).toEqual({
    readBytesPerSecond: 90 << 20,
    writeBytesPerSecond: 15 << 20,
    queueDepth: 2,
    iops: 1500,
  });
  for (const patch of [
    { readMiBps: -1 },
    { writeMiBps: 0 },
    { queueDepth: 1025 },
    { queueDepth: null },
    { iops: 0 },
    { iops: 0.5 },
  ]) {
    expect(() => parseProfile({ ...profile, disk: { ...disk, ...patch } })).toThrow();
  }
});

it("models external pressure without reducing the engine's memory budget", () => {
  const profile = { ...loadProfile("desktop"), memoryMiB: 96 };
  const memory = { capacityMiB: 16, pressureMiB: 10, failAt: 3 };
  const resolved = parseProfile({ ...profile, memory });
  expect(resolved.memoryMiB).toBe(96);
  expect(workerEnvironment(resolved).memory).toEqual({
    capacityBytes: 16 << 20,
    pressureBytes: 10 << 20,
    failAt: 3,
  });
  for (const patch of [
    { capacityMiB: 0 },
    { pressureMiB: 17 },
    { failAt: 0 },
    { failAt: 0.5 },
    { capacity: 1 },
  ]) {
    expect(() => parseProfile({ ...profile, memory: { ...memory, ...patch } })).toThrow();
  }
});

it("applies the shared server queue to both remotes and checks its limits", () => {
  const profile = loadProfile("simulation/environments/constrained.json");
  expect(workerEnvironment(profile).server).toEqual({
    requestLimit: 1,
    processingMs: 3,
    storageMs: 7,
  });
  for (const patch of [
    { requestLimit: 0 },
    { requestLimit: 1.5 },
    { processingMs: Infinity },
    { storageMs: -1 },
    { latency: 5 },
  ]) {
    expect(() => parseProfile({ ...profile, server: { ...profile.server, ...patch } })).toThrow();
  }
});
