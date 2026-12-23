import { expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root } from "./main";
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
    expect(first).not.toContain("tests/simulation/host");
    expect(first).not.toContain("simulation/runner");
    expect(first.match(/"simulation\/host"/g)).toHaveLength(1);
    const host = "simulation/host/src/lib.rs";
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

it("pins the Bun simulation adapter only for API runs and preserves the checkout engine", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "synch-pinned-api-"));
  try {
    const adapter = "apps/api/test/simulation/server.ts";
    const engine = "apps/api/src/server/engine/index.ts";
    for (const file of [adapter, engine]) {
      await mkdir(dirname(join(checkout, file)), { recursive: true });
      await writeFile(join(checkout, file), "checkout version");
    }
    for (const file of ["Cargo.toml", "Cargo.lock"])
      await writeFile(join(checkout, file), await readFile(join(root, file)));
    await stageSimulation(checkout, root);
    expect(await readFile(join(checkout, adapter), "utf8")).toBe("checkout version");
    await stageSimulation(checkout, root, true);
    expect(await readFile(join(checkout, adapter), "utf8")).toBe(
      await readFile(join(root, adapter), "utf8"),
    );
    expect(await readFile(join(checkout, engine), "utf8")).toBe("checkout version");
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
});

it("redirects older test consumers to a single shared host", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "synch-test-host-"));
  try {
    const manifests = [
      ["tests/simulation/explorer", "../host"],
      ["tests/simulation/regressions", "../host"],
      ["tests/contracts/rust", "../../simulation/host"],
    ];
    await mkdir(join(checkout, "tests/simulation/host"), { recursive: true });
    await writeFile(join(checkout, "tests/simulation/host/Cargo.toml"), "[package]\n");
    await writeFile(
      join(checkout, "Cargo.toml"),
      '[workspace]\nmembers = [\n    "tests/simulation/host",\n]\n',
    );
    await writeFile(join(checkout, "Cargo.lock"), "version = 4\n");
    for (const [folder, path] of manifests) {
      await mkdir(join(checkout, folder), { recursive: true });
      await writeFile(
        join(checkout, folder, "Cargo.toml"),
        `sync-simulation-host = { path = "${path}", features = ["correctness"] }\n`,
      );
    }
    await stageSimulation(checkout, root);
    await stageSimulation(checkout, root);
    const members = await readFile(join(checkout, "Cargo.toml"), "utf8");
    expect(members).not.toContain("tests/simulation/host");
    expect(members.match(/"simulation\/host"/g)).toHaveLength(1);
    for (const [folder] of manifests) {
      expect(await readFile(join(checkout, folder, "Cargo.toml"), "utf8")).toBe(
        'sync-simulation-host = { path = "../../../simulation/host", features = ["correctness"] }\n',
      );
    }
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
});
