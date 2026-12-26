import { readFile } from "node:fs/promises";
import { describe, expect, it } from "bun:test";
import { options, parseCommand } from "../cli/main";
import { environment, plannedScenario } from "./plans";
import { movedPath, scenarioRecipes } from "../runners/fixtures";

describe("workload selection", () => {
  it("plans distinct multi-block transfers and constrains concurrent workloads", () => {
    const { groups } = options(["--suite", "pipeline"]);
    expect(groups.map(g => g.scenario.plan!.workload)).toEqual([
      "single-push", "priority", "shared-pull", "initial-push", "initial-pull", "attachment-save",
    ]);
    expect(scenarioRecipes(groups.at(-1)!.scenario)).toMatchObject([
      { path: "blocks.bin", size: 32 * 1024 ** 2 }, { path: "notes/0000.md", size: 4096 },
    ]);
    expect(() => options(["--workload", "attachment-save", "--dataset", "blocks"])).toThrow("blocks-note");
    expect(() => options(["--workload", "priority", "--dataset", "blocks-note"])).toThrow();
    expect(() => options(["--backend", "wasm", "--workload", "shared-pull"])).toThrow();
  });

  it("restricts an attachment update to a single multi-block file on Wasm", () => {
    const args = ["--workload", "attachment-pull", "--dataset"];
    for (const dataset of ["blocks", "blocks-tail"]) {
      const [{ scenario }] = options(["--backend", "wasm", ...args, dataset]).groups;
      expect(scenario.operation).toBe("incremental");
      expect(scenarioRecipes(scenario)).toMatchObject([{ path: "blocks.bin", changed: true }]);
    }
    expect(() => options(["--backend", "wasm", ...args, "notes-10"])).toThrow();
    expect(() => options([...args, "blocks"])).toThrow();
  });

  it("routes watched creates through the Wasm event handler for every note", () => {
    const args = ["--workload", "watch-create", "--network", "satellite", "--dataset", "notes-1k"];
    const [{ client, scenario }] = options(["--backend", "wasm", ...args]).groups;
    expect(client).toBe("node-wasm");
    expect(scenario.operation).toBe("push");
    expect(scenario.commitDelayMs).toBe(600);
    expect(scenarioRecipes(scenario)).toHaveLength(1000);
    expect(() => options(["--backend", "native", ...args])).toThrow();
    expect(() => options(["--backend", "simulation", ...args])).toThrow();
    expect(() => options(["--backend", "wasm", "--workload", "watch-create", "--dataset", "mixed"])).toThrow();
  });

  it("models high latency at broadband bandwidth with the server batch ceiling", () => {
    const { groups } = options(["--workload", "initial-pull", "--network", "satellite", "--batch-size", "256"]);
    const plan = groups[0].scenario.plan!;
    expect(plan.batchSize).toBe(256);
    expect(environment(plan)).toEqual({ ...environment({ ...plan, network: "broadband" }), rttMs: 600 });
  });

  it("expands one knob at a time with a stable ID per policy", () => {
    const input = options(["--", "--workload", "initial-pull", "--dataset", "notes-10k",
      "--network", "mobile", "--backend", "simulation", "--disk", "slow", "--sweep", "concurrency=2,4,8,16"]);
    expect(input.runtime).toBe("simulation");
    expect(input.snapshots).toBe(false);
    const cases = input.groups.map(g => g.scenario);
    expect(cases.map(s => s.plan!.concurrency)).toEqual([2, 4, 8, 16]);
    expect(new Set(cases.map(s => s.id)).size).toBe(4);
    expect(environment(cases[0].plan!)).toMatchObject({ rttMs: 120, statMs: 0.5 });
    for (const scenario of cases) expect(plannedScenario(scenario.plan!, "simulation")).toEqual(scenario);
  });

  it("keeps offline scans local, accounts for every preset and validates all advertised suites", () => {
    for (const backend of ["wasm", "simulation"]) {
      for (const [suite, size] of [["smoke", 3], ["core", 6], ["extended", 6], ["scale", 5]] as const) {
        const config = options(["--backend", backend, "--suite", suite, "--iterations", "2"]);
        expect(config.groups).toHaveLength(size);
        expect(config.snapshots).toBe(backend === "wasm" && suite !== "scale");
        expect(new Set(config.groups.map(g => g.scenario.id)).size).toBe(size);
        for (const { client, scenario } of config.groups) {
          expect(plannedScenario(scenario.plan!, client)).toEqual(scenario);
        }
      }
    }
    const core = options(["--suite", "core", "--network", "mobile"]).groups;
    expect(core.map(g => g.scenario.plan!.network)).toEqual(["local", ...Array(5).fill("mobile")]);
    expect(core.every(g => g.scenario.fixture === "initial-notes-10k")).toBe(true);
  });

  it("maps native and Wasm integration plans to real clients", () => {
    const desktop = options(["--backend", "wasm", "--workload", "initial-push", "--memory-mib", "1024"]);
    expect(desktop.groups[0].scenario.id).toEndWith("-m1024");
    expect(desktop.groups[0].scenario.plan?.memoryMiB).toBe(1024);
    expect(() => options(["--backend", "native", "--workload", "initial-push", "--memory-mib", "1024"])).toThrow();
    const native = options(["--backend", "native", "--workload", "initial-push"]);
    expect(native.runtime).toBe("self-host");
    expect(native.groups[0].client).toBe("rust-native");
    const config = options(["--server", "cloudflare", "--workload", "initial-pull",
      "--network", "mobile", "--iterations", "2", "--no-snapshot"]);
    expect(config.runtime).toBe("cloudflare");
    expect(config.snapshots).toBe(false);
    expect(config.groups[0].scenario).toMatchObject({
      plan: { disk: "filesystem" }, downloadDelayMs: 120, bandwidth: [{ afterMs: 0, bytesPerSecond: 10 * 1024 ** 2 }],
    });
    expect(options(["--workload", "single-push"]).runtime).toBe("simulation");
    expect(options([]).snapshots).toBe(true);
    expect(options(["--client", "node-wasm"]).snapshots).toBe(false);
  });

  it("shares one deterministic dataset across backends and moves one whole folder", () => {
    const recipes = (backend: string) => scenarioRecipes(options(["--backend", backend, "--workload", "move"]).groups[0].scenario);
    const data = recipes("simulation");
    expect(data).toEqual(recipes("wasm"));
    const moved = data.filter(e => e.changed);
    expect(moved.length).toBe(1000);
    expect(data.filter(e => e.path.startsWith("source/"))).toEqual(moved);
    expect(movedPath(moved[0].path)).toBe("moved/notes/0/note-0.md");
    expect(() => movedPath("unrelated/one.md")).toThrow();
    expect(scenarioRecipes(options(["--workload", "offline"]).groups[0].scenario).filter(e => e.changed)).toHaveLength(100);
  });

  it("rejects unsupported or ambiguous combinations before building anything", () => {
    const invalid = [
      ["--backend", "unknown"], ["--workload", "constructor"], ["--dataset", "notes-1k"],
      ["--workload", "resume", "--dataset", "notes-10"], ["--workload", "reopen", "--network", "mobile"],
      ["--workload", "move", "--dataset", "mixed"], ["--workload", "offline", "--dataset", "attachments"],
      ["--suite", "core", "--workload", "single-push"], ["--workload", "move", "--scenario", "push-mixed-no-delay"],
      ["--backend", "simulation", "--server", "self-host"], ["--backend", "wasm", "--disk", "memory"],
      ["--backend", "wasm", "--client", "rust-native"], ["--backend", "native", "--workload", "reopen"],
      ["--backend", "wasm", "--concurrency", "1"], ["--backend", "simulation", "--readers", "0"],
      ["--workload", "initial-pull", "--memory-mib", "1025"], ["--workload", "initial-pull", "--batch-size", "257"],
      ["--workload", "initial-pull", "--concurrency", "2", "--sweep", "concurrency=2,4"],
      ["--suite", "core", "--sweep", "concurrency=2,4"], ["--workload", "reopen", "--sweep", "concurrency=2,4"],
      ...["concurrency=0,1", "concurrency=2,2", "concurrency=3.5,4", "readers=2,4", "constructor=1,2", "batch-size=4"]
        .map(v => ["--workload", "initial-pull", "--sweep", v]),
    ];
    for (const args of invalid) expect(() => options(args), args.join(" ")).toThrow();
  });
});

it("keeps all README commands runnable from the workspace root", async () => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const examples = [...readme.matchAll(/pnpm bench:sync(:compare)? -- ([^\n`]+)/g)];
  expect(examples.length).toBeGreaterThanOrEqual(10);
  for (const [, compare, args] of examples) {
    const argv = args.trim().replaceAll('"', "").split(/\s+/);
    const { config, replay } = parseCommand(argv, !!compare);
    if (replay) {
      expect(replay[0]).toBe(argv[0]);
      expect(replay[1]).toEndWith(".json");
      if (replay[0] === "--reduce") expect(replay[3]).toContain("reduced.json");
    } else {
      expect(config.groups.length).toBeGreaterThan(0);
    }
  }
});

it("keeps memory IDs and applies the API remote to every simulation plan", () => {
  const args = ["--backend", "simulation", "--suite", "core"];
  const memory = options(args);
  expect(options([...args, "--remote", "memory"])).toEqual(memory);
  const api = options([...args, "--remote", "api"], true);
  for (const [index, { scenario }] of api.groups.entries()) {
    const original = memory.groups[index].scenario;
    expect(original.plan!.remote).toBe("memory");
    expect(scenario.id).toBe(original.id + "-api");
    expect(scenario.plan).toEqual({ ...original.plan!, remote: "api" });
    expect(scenarioRecipes(scenario)).toEqual(scenarioRecipes(original));
  }
  for (const invalid of [
    ["--remote", "api"],
    ["--workload", "initial-pull", "--remote", "unknown"],
    ["--backend", "native", "--remote", "memory"],
    ["--backend", "wasm", "--remote", "api"],
    ["--server", "self-host", "--workload", "initial-push", "--remote", "api"],
  ]) expect(() => options(invalid)).toThrow();
});

it("crosses environments with a policy sweep and rejects ambiguous matrices", () => {
  const args = ["--workload", "initial-pull", "--dataset", "notes-10"];
  const matrix = [...args, "--env", "desktop,low-end-mobile", "--sweep", "concurrency=2,4,8"];
  const { groups } = options(matrix, true);
  expect(groups.map(g => g.scenario.plan!.memoryMiB)).toEqual([512, 512, 512, 128, 128, 128]);
  expect(new Set(groups.map(g => g.scenario.id)).size).toBe(6);
  expect(new Set(groups.map(g => g.scenario.plan!.profileFingerprint)).size).toBe(2);
  for (const { scenario } of groups) {
    expect(scenario.plan!.profileFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(plannedScenario(scenario.plan!, "simulation")).toEqual(scenario);
  }
  expect(options(["--env", "desktop,mobile"]).groups).toHaveLength(5);
  for (const extra of [
    ["--env", "desktop,desktop"], ["--env", "mobile,"], ["--env", "desktop,mobile", "--network", "local"],
    ["--env", "desktop,mobile", "--sweep", "concurrency=" + Array.from({ length: 16 }, (_, i) => i + 1).join(",")],
  ]) expect(() => options([...args, ...extra])).toThrow();
});

it("keeps traces opt-in and limited to simulated measured samples", async () => {
  const { artifacts } = await import("../runners/simulation");
  const args = ["--workload", "initial-pull"];
  expect(options(args).trace).toBeUndefined();
  const config = options([...args, "--trace"], true);
  expect(config.trace).toBe(true);
  const { scenario } = config.groups[0];
  expect(artifacts("out", scenario, -1, true).trace).toBeUndefined();
  expect(artifacts("out", scenario, 0, true, "base").trace).not.toBe(artifacts("out", scenario, 0, true, "candidate").trace);
  for (const backend of ["wasm", "native"]) expect(() => options(["--trace", "--backend", backend, ...args])).toThrow("--trace");
});

it("requires a live source for foreground edits and checks adapter support before setup", () => {
  const args = ["--workload", "initial-edit", "--iterations", "2", "--dataset", "notes-10"];
  expect(options(["--backend", "wasm", ...args]).snapshots).toBe(false);
  expect(() => options(["--backend", "native", ...args])).toThrow("does not support");
  expect(() => options(["--workload", "initial-edit", "--dataset", "mixed"])).toThrow("notes dataset");
  for (const backend of ["wasm", "simulation"]) {
    const initial = options(["--backend", backend, ...args]).groups[0].scenario;
    expect(scenarioRecipes(initial).every(entry => !entry.changed)).toBe(true);
  }
});

it("rejects fault boundaries that a selected backend or workload cannot reach", () => {
  const command = (workload: string, fault: string, ...extra: string[]) =>
    options(["--workload", workload, "--fault", fault, ...extra]).groups[0].scenario;
  expect(command("initial-pull", "disk-full", "--fault-at", "2").plan?.fault).toEqual({ kind: "disk-full", at: 2 });
  expect(command("single-push", "lost-commit-reply", "--remote", "api").id).toEndWith("-api-ack1");
  expect(() => command("single-push", "lost-commit-reply")).toThrow("--remote api");
  expect(() => command("initial-pull", "timeout", "--backend", "wasm")).toThrow();
  expect(() => command("initial-pull", "throttle", "--fault-at", "0")).toThrow();
  expect(() => options(["--workload", "initial-pull", "--fault-at", "2"])).toThrow();
  for (const [work, fault] of [
    ["initial-scan", "disconnect"], ["single-push", "write-failure"], ["initial-pull", "upload-interrupted"],
    ["move", "upload-interrupted"], ["single-push", "constructor"], ["initial-push", "disk-full"],
  ]) expect(() => command(work, fault)).toThrow();
});

it("separates replay from new runs and names each fault recording independently", async () => {
  const { artifacts } = await import("../runners/simulation");
  expect(parseCommand(["--", "--replay", "run.json"]).replay?.[0]).toBe("--replay");
  expect(parseCommand(["--reduce", "run.json", "--output", "small.json"]).replay?.[2]).toBe("--output");
  for (const args of [["--replay"], ["--replay", "x", "--seed", "7"], ["--reduce", "x"], ["--reduce", "x", "--output", ""]]) {
    expect(() => parseCommand(args)).toThrow();
  }
  const { scenario } = options(["--workload", "initial-pull", "--fault", "timeout"]).groups[0];
  const paths = (["run", "base", "candidate"] as const).flatMap(side => [-1, 0, 1].map(i => artifacts("output", scenario, i, false, side).replay));
  expect(new Set(paths).size).toBe(9);
  expect(artifacts("output", options(["--workload", "single-pull"]).groups[0].scenario, 0)).toEqual({ trace: undefined, replay: undefined });
});

it("limits memory SQLite to standalone API simulations", () => {
  const args = ["--workload", "initial-push", "--dataset", "notes-10"];
  const api = [...args, "--remote", "api"];
  expect(() => options([...args, "--memory-sqlite"])).toThrow("--remote api");
  expect(() => options([...api, "--memory-sqlite"], true)).toThrow("standalone");
  expect(options(api).memorySqlite).toBeFalsy();
  expect(options([...api, "--memory-sqlite"]).memorySqlite).toBe(true);
});
