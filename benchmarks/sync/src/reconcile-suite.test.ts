import { expect, it } from "bun:test";
import { options } from "./cli";
import { reconcileIds, selectScenarios } from "./profiles";

it("isolates local reconcile workloads from transfer suites", () => {
  const { groups } = options(["--suite", "reconcile"]);
  expect(groups.map(g => g.scenario.id)).toEqual([...reconcileIds]);
  for (const { client, scenario } of groups) {
    expect(client).toBe("node-wasm");
    expect(scenario.operation).toBe("reconcile");
    expect(scenario.id).toBe(scenario.fixture);
    expect(options(["--scenario", scenario.id], true).groups).toEqual([{ client, scenario }]);
  }
  for (const suite of ["smoke", "quick", "full", "bandwidth", "memory"]) {
    expect(selectScenarios(suite).some(s => s.operation === "reconcile")).toBe(false);
  }
});

it("rejects unsupported reconcile environments", () => {
  for (const args of [["--server", "cloudflare"], ["--client", "rust-native"], ["--client", "all"]]) {
    expect(() => options(["--suite", "reconcile", ...args])).toThrow();
  }
});

it("never starts a transfer for an explicit local suite", () => {
  expect(() => options(["--suite", "reconcile", "--scenario", "push-mixed-no-delay"])).toThrow("Cannot mix");
  expect(() => options(["--suite", "quick", "--scenario", "initial-notes-1k"])).toThrow("Cannot mix");
});
