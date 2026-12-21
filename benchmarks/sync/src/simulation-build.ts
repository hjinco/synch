import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const simulationHost = "simulation/host";
export const simulationAdapter = "crates/sync-runtime/src/application/blocks/benchmark.rs";
const moduleFile = "crates/sync-runtime/src/application/blocks.rs";

export const simulationBuildArgs = (root: string) => [
  "build", "--locked", "--profile", "simulation", "--target-dir", join(root, "target"), "-p", "sync-simulation",
];

const workspacePackage = (name: string) => new RegExp(
  String.raw`^\[\[package\]\]\nname = "${name}"\nversion = "[^"]+"\ndependencies = \[[^\]]+\]`, "m",
);
const workerPackage = workspacePackage("sync-simulation");
const hostPackage = workspacePackage("sync-simulation-host");

export async function buildInputs(root: string) {
  const read = (name: string) => readFile(join(root, name), "utf8");
  const profile = (await read("Cargo.toml")).match(/^\[profile\.simulation\]\n[^[]+/m)?.[0].trim();
  const lock = await read("Cargo.lock");
  const worker = lock.match(workerPackage)?.[0];
  const host = lock.match(hostPackage)?.[0];
  if (!profile || !worker || !host) throw new Error("Incomplete simulation workspace");
  return { profile, worker, host, adapter: await read(simulationAdapter) };
}

/** Install the benchmark host and test adapter in an owned worktree.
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
  await rm(join(checkout, simulationHost), { recursive: true, force: true });
  await cp(join(frozen, simulationHost), join(checkout, simulationHost), { recursive: true });
  await cp(join(frozen, simulationAdapter), join(checkout, simulationAdapter));
  await update(moduleFile, s => s.includes("pub mod benchmark;") ? s :
    s.replace(/^mod batch;/m, 'mod batch;\n#[cfg(feature = "test-support")]\npub mod benchmark;'));
  await update("Cargo.toml", s => {
    for (const member of ["benchmarks/sync/simulation", simulationHost]) {
      if (!s.includes(`"${member}"`)) s = s.replace(/^members = \[$/m, `members = [\n    "${member}",`);
    }
    return s.includes("[profile.simulation]") ? s.replace(/^\[profile\.simulation\]\n[^[]+/m, inputs.profile + "\n\n")
      : s + "\n" + inputs.profile + "\n";
  });
  await update("Cargo.lock", s => {
    for (const [pattern, entry] of [[workerPackage, inputs.worker], [hostPackage, inputs.host]] as const) {
      s = pattern.test(s) ? s.replace(pattern, entry) : s + "\n" + entry + "\n";
    }
    return s;
  });
}
