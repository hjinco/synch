import { readFile } from "node:fs/promises";
import { describe, expect, it } from "bun:test";
import { options } from "./cli";
import { environment, plannedScenario } from "./plans";
import { movedPath, scenarioRecipes } from "./fixtures";

describe("workload selection", () => {
  it("routes watched creates through the Wasm event handler for every note", () => {
    const args = ["--workload", "watch-create", "--network", "satellite", "--dataset", "notes-1k"];
    const [{ client, scenario }] = options(["--backend", "wasm", ...args]).groups;
    expect(client).toBe("node-wasm");
    expect(scenario.operation).toBe("push");
    expect(scenario.commitDelayMs).toBe(600);
    expect(scenarioRecipes(scenario)).toHaveLength(1000);
    expect(() => options(["--backend", "native", ...args])).toThrow();
    expect(() => options(["--backend", "simulation", ...args])).toThrow();
    expect(() =>
      options(["--backend", "wasm", "--workload", "watch-create", "--dataset", "mixed"]),
    ).toThrow();
  });

  it("models high latency at broadband bandwidth with the server batch ceiling", () => {
    const { groups } = options([
      "--workload",
      "initial-pull",
      "--network",
      "satellite",
      "--batch-size",
      "256",
    ]);
    const plan = groups[0].scenario.plan!;
    expect(plan.batchSize).toBe(256);
    expect(environment(plan)).toEqual({
      ...environment({ ...plan, network: "broadband" }),
      rttMs: 600,
    });
  });

  it("expands one knob at a time with a stable ID per policy", () => {
    const input = options([
      "--",
      "--workload",
      "initial-pull",
      "--dataset",
      "notes-10k",
      "--network",
      "mobile",
      "--backend",
      "simulation",
      "--disk",
      "slow",
      "--sweep",
      "concurrency=2,4,8,16",
    ]);
    expect(input.runtime).toBe("simulation");
    expect(input.snapshots).toBe(false);
    const cases = input.groups.map((g) => g.scenario);
    expect(cases.map((s) => s.plan!.concurrency)).toEqual([2, 4, 8, 16]);
    expect(new Set(cases.map((s) => s.id)).size).toBe(4);
    expect(environment(cases[0].plan!)).toMatchObject({ rttMs: 120, statMs: 0.5 });
    for (const scenario of cases)
      expect(plannedScenario(scenario.plan!, "simulation")).toEqual(scenario);
  });

  it("keeps offline scans local, accounts for every preset and validates all advertised suites", () => {
    for (const backend of ["wasm", "simulation"]) {
      for (const [suite, size] of [
        ["smoke", 3],
        ["core", 6],
        ["extended", 6],
        ["scale", 5],
      ] as const) {
        const config = options(["--backend", backend, "--suite", suite, "--iterations", "2"]);
        expect(config.groups).toHaveLength(size);
        expect(config.snapshots).toBe(backend === "wasm" && suite !== "scale");
        expect(new Set(config.groups.map((g) => g.scenario.id)).size).toBe(size);
        for (const { client, scenario } of config.groups) {
          expect(plannedScenario(scenario.plan!, client)).toEqual(scenario);
        }
      }
    }
    const core = options(["--suite", "core", "--network", "mobile"]).groups;
    expect(core.map((g) => g.scenario.plan!.network)).toEqual([
      "local",
      ...Array(5).fill("mobile"),
    ]);
    expect(core.every((g) => g.scenario.fixture === "initial-notes-10k")).toBe(true);
  });

  it("maps native and Wasm integration plans to real clients", () => {
    const desktop = options([
      "--backend",
      "wasm",
      "--workload",
      "initial-push",
      "--memory-mib",
      "1024",
    ]);
    expect(desktop.groups[0].scenario.id).toEndWith("-m1024");
    expect(desktop.groups[0].scenario.plan?.memoryMiB).toBe(1024);
    expect(() =>
      options(["--backend", "native", "--workload", "initial-push", "--memory-mib", "1024"]),
    ).toThrow();
    const native = options(["--backend", "native", "--workload", "initial-push"]);
    expect(native.runtime).toBe("self-host");
    expect(native.groups[0].client).toBe("rust-native");
    const config = options([
      "--server",
      "cloudflare",
      "--workload",
      "initial-pull",
      "--network",
      "mobile",
      "--iterations",
      "2",
      "--no-snapshot",
    ]);
    expect(config.runtime).toBe("cloudflare");
    expect(config.snapshots).toBe(false);
    expect(config.groups[0].scenario).toMatchObject({
      plan: { disk: "filesystem" },
      downloadDelayMs: 120,
      bandwidth: [{ afterMs: 0, bytesPerSecond: 10 * 1024 ** 2 }],
    });
    expect(options(["--workload", "single-push"]).runtime).toBe("simulation");
    expect(options([]).snapshots).toBe(true);
    expect(options(["--client", "node-wasm"]).snapshots).toBe(false);
  });

  it("shares one deterministic dataset across backends and moves one whole folder", () => {
    const recipes = (backend: string) =>
      scenarioRecipes(options(["--backend", backend, "--workload", "move"]).groups[0].scenario);
    const data = recipes("simulation");
    expect(data).toEqual(recipes("wasm"));
    const moved = data.filter((e) => e.changed);
    expect(moved.length).toBe(1000);
    expect(data.filter((e) => e.path.startsWith("source/"))).toEqual(moved);
    expect(movedPath(moved[0].path)).toBe("moved/notes/0/note-0.md");
    expect(() => movedPath("unrelated/one.md")).toThrow();
    expect(
      scenarioRecipes(options(["--workload", "offline"]).groups[0].scenario).filter(
        (e) => e.changed,
      ),
    ).toHaveLength(100);
  });

  it("rejects unsupported or ambiguous combinations before building anything", () => {
    const invalid = [
      ["--backend", "unknown"],
      ["--workload", "constructor"],
      ["--dataset", "notes-1k"],
      ["--workload", "resume", "--dataset", "notes-10"],
      ["--workload", "reopen", "--network", "mobile"],
      ["--workload", "move", "--dataset", "mixed"],
      ["--workload", "offline", "--dataset", "attachments"],
      ["--suite", "core", "--workload", "single-push"],
      ["--workload", "move", "--scenario", "push-mixed-no-delay"],
      ["--backend", "simulation", "--server", "self-host"],
      ["--backend", "wasm", "--disk", "memory"],
      ["--backend", "wasm", "--client", "rust-native"],
      ["--backend", "native", "--workload", "reopen"],
      ["--backend", "wasm", "--concurrency", "1"],
      ["--backend", "simulation", "--readers", "0"],
      ["--workload", "initial-pull", "--memory-mib", "1025"],
      ["--workload", "initial-pull", "--batch-size", "257"],
      ["--workload", "initial-pull", "--concurrency", "2", "--sweep", "concurrency=2,4"],
      ["--suite", "core", "--sweep", "concurrency=2,4"],
      ["--workload", "reopen", "--sweep", "concurrency=2,4"],
      ...[
        "concurrency=0,1",
        "concurrency=2,2",
        "concurrency=3.5,4",
        "readers=2,4",
        "constructor=1,2",
        "batch-size=4",
      ].map((v) => ["--workload", "initial-pull", "--sweep", v]),
    ];
    for (const args of invalid) expect(() => options(args), args.join(" ")).toThrow();
  });
});

it("keeps all README commands runnable from the workspace root", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const examples = [...readme.matchAll(/pnpm bench:sync(:compare)? -- ([^\n`]+)/g)];
  expect(examples.length).toBeGreaterThanOrEqual(10);
  for (const [, compare, args] of examples) {
    const selection = options(args.trim().split(/\s+/), !!compare);
    expect(selection.groups.length).toBeGreaterThan(0);
  }
});
