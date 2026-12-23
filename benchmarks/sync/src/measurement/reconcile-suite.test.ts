import { expect, it } from "bun:test";
import { options } from "../cli/main";
import { reconcileIds, selectScenarios } from "../planning/profiles";

it("isolates local reconcile workloads from transfer suites", () => {
  const { groups } = options(["--suite", "reconcile"]);
  expect(groups.map((g) => g.scenario.id)).toEqual([...reconcileIds]);
  for (const { client, scenario } of groups) {
    expect(client).toBe("node-wasm");
    expect(scenario.operation).toBe("reconcile");
    expect(scenario.id).toBe(scenario.fixture);
    expect(options(["--scenario", scenario.id], true).groups).toEqual([{ client, scenario }]);
  }
  for (const suite of ["smoke", "quick", "full", "bandwidth", "memory"]) {
    expect(selectScenarios(suite).some((s) => s.operation === "reconcile")).toBe(false);
  }
});

it("rejects unsupported reconcile environments", () => {
  for (const args of [
    ["--server", "cloudflare"],
    ["--client", "rust-native"],
    ["--client", "all"],
  ]) {
    expect(() => options(["--suite", "reconcile", ...args])).toThrow();
  }
});

it("never starts a transfer for an explicit local suite", () => {
  expect(() => options(["--suite", "reconcile", "--scenario", "push-mixed-no-delay"])).toThrow(
    "Cannot mix",
  );
  expect(() => options(["--suite", "quick", "--scenario", "initial-notes-1k"])).toThrow(
    "Cannot mix",
  );
});

it("sweeps one scan limit at a time on an identical fixture", () => {
  const { groups } = options(["--suite", "reconcile-tuning"]);
  expect(new Set(groups.map((g) => g.scenario.id)).size).toBe(10);
  for (const { scenario } of groups) {
    expect(scenario.widths?.hash === 8 || scenario.widths?.metadata === 8).toBe(true);
    expect(scenario.fixture).toBe("initial-notes-10k");
    expect(options(["--scenario", scenario.id]).groups[0].scenario).toEqual(scenario);
  }
});
