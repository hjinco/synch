import { expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./cli";
import { buildInputs, stageSimulation } from "./simulation-build";

it("pins the simulation host on an older checkout without changing its runtime", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "synch-pinned-driver-"));
  try {
    const path = join(checkout, "crates/sync-runtime/src/application/blocks.rs");
    const manifest = join(checkout, "Cargo.toml");
    const lock = join(checkout, "Cargo.lock");
    await mkdir(join(checkout, "crates/sync-runtime/src/application/blocks"), { recursive: true });
    const modules = "mod batch;\nmod dispatch;\n";
    await writeFile(path, modules);
    const previousAdapter = join(
      checkout,
      "crates/sync-runtime/src/application/blocks/benchmark.rs",
    );
    await writeFile(previousAdapter, "// checkout-specific source");
    await writeFile(
      manifest,
      '[workspace]\nmembers = [\n    "simulation/host",\n    "simulation/runner",\n    "crates/sync-runtime",\n]\n[profile.release]\nlto = true\n',
    );
    const original = 'version = 4\n\n[[package]]\nname = "sync-runtime"\nversion = "0.1.0"\n';
    const oldRunner =
      '[[package]]\nname = "sync-simulation-runner"\nversion = "0.1.0"\ndependencies = [\n "sync-simulation-host",\n]';
    await writeFile(lock, original + oldRunner);
    const frozen = await buildInputs(root);
    await stageSimulation(checkout, root);
    expect(await buildInputs(checkout)).toEqual(frozen);
    expect(await readFile(lock, "utf8")).toBe(
      original + "\n" + frozen.worker + "\n\n" + frozen.host + "\n",
    );
    const first = await readFile(manifest, "utf8");
    expect(first).toContain("benchmarks/sync/simulation");
    expect(first).toContain("tests/simulation/host");
    expect(first).not.toContain("simulation/runner");
    expect(first).not.toContain('"simulation/host"');
    const host = "tests/simulation/host/src/lib.rs";
    expect(await readFile(join(checkout, host), "utf8")).toBe(
      await readFile(join(root, host), "utf8"),
    );
    expect(first).toContain("[profile.release]\nlto = true");
    await stageSimulation(checkout, root);
    expect(await readFile(path, "utf8")).toBe(modules);
    expect(await readFile(previousAdapter, "utf8")).toBe("// checkout-specific source");
    expect((await readFile(manifest, "utf8")).trim()).toEqual(first.trim());
    expect(await buildInputs(checkout)).toEqual(frozen);
    expect(await readFile(lock, "utf8")).toBe(
      original + "\n" + frozen.worker + "\n\n" + frozen.host + "\n",
    );
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
});
