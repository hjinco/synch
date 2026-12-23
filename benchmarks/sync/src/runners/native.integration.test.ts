import { beforeAll, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReport, nativeBuildArgs, options, root } from "../cli/main";
import { runSample } from "./runner";
import { validateReport } from "../reporting/report";

beforeAll(() => {
  execFileSync("cargo", nativeBuildArgs(root), { cwd: root, stdio: "inherit" });
}, 20 * 60_000);

it("shares one seed across isolated Wasm and native pull workers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-cross-client-"));
  try {
    const fixture = async (backend: string) => {
      const report = await createReport(
        options(["--backend", backend, "--workload", "initial-pull", "--dataset", "notes-10"]),
      );
      const group = report.scenarios[0];
      const sample = await runSample(
        root,
        report.runtime,
        group.scenario,
        false,
        undefined,
        undefined,
        group.client,
        directory,
      );
      expect(sample.error).toBeNull();
      expect(sample.status).toBe("passed");
      expect(sample.metrics?.filesApplied).toBe(10);
      expect(sample.preparationPhasesMs?.restore).toBeGreaterThan(0);
      group.samples.push(sample);
      validateReport(report);
      return sample;
    };
    const a = await fixture("wasm");
    const b = await fixture("native");
    expect(a.preparationPhasesMs?.seed).toBeGreaterThan(0);
    expect(b.preparationPhasesMs?.seed).toBeUndefined();
    expect(a.fixture).toEqual(b.fixture);
    expect(a.policy).toEqual(b.policy);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("verifies a native push using an independent Wasm reader", async () => {
  const config = options([
    "--backend",
    "native",
    "--workload",
    "initial-push",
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
  expect(sample.metrics?.filesApplied).toBe(10);
  group.samples.push(sample);
  validateReport(report);
});
