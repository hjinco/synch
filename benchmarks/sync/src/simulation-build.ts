import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const simulationAdapter = "crates/sync-runtime/src/application/blocks/benchmark.rs";
const moduleFile = "crates/sync-runtime/src/application/blocks.rs";

export const simulationBuildArgs = (root: string) => [
  "build", "--locked", "--profile", "simulation", "--target-dir", join(root, "target"), "-p", "sync-simulation",
];

const workerPackage = /^\[\[package\]\]\nname = "sync-simulation"\nversion = "[^"]+"\ndependencies = \[[^\]]+\]/m;

export async function buildInputs(root: string) {
  const read = (name: string) => readFile(join(root, name), "utf8");
  const profile = (await read("Cargo.toml")).match(/^\[profile\.simulation\]\n[^[]+/m)?.[0].trim();
  const worker = (await read("Cargo.lock")).match(workerPackage)?.[0];
  if (!profile || !worker) throw new Error("Incomplete simulation workspace");
  return { profile, worker, adapter: await read(simulationAdapter) };
}

/** Install only the benchmark crate and test adapter in an owned worktree.
 * Older V3 revisions lack the workspace entry. Cargo --locked still rejects
 * any change to their product dependencies. */
export async function stageSimulation(checkout: string, frozen: string) {
  const inputs = await buildInputs(frozen);
  const update = async (path: string, apply: (text: string) => string) => {
    const file = join(checkout, path);
    const source = await readFile(file, "utf8");
    const output = apply(source);
    if (source !== output) await writeFile(file, output);
  };
  await cp(join(frozen, simulationAdapter), join(checkout, simulationAdapter));
  await update(moduleFile, s => s.includes("pub mod benchmark;") ? s :
    s.replace(/^mod batch;/m, 'mod batch;\n#[cfg(feature = "test-support")]\npub mod benchmark;'));
  await update("Cargo.toml", s => {
    if (!s.includes('"benchmarks/sync/simulation"')) {
      s = s.replace(/^members = \[$/m, 'members = [\n    "benchmarks/sync/simulation",');
    }
    return s.includes("[profile.simulation]") ? s.replace(/^\[profile\.simulation\]\n[^[]+/m, inputs.profile + "\n\n")
      : s + "\n" + inputs.profile + "\n";
  });
  await update("Cargo.lock", s => {
    return workerPackage.test(s) ? s.replace(workerPackage, inputs.worker) : s + "\n" + inputs.worker + "\n";
  });
}
