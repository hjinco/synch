import { existsSync } from "node:fs";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const simulationHost = "simulation/host";
export const definitionSources = [
  "benchmarks/sync",
  "packages/sync-testkit",
  "simulation/config",
  "simulation/scenarios",
  "simulation/environments",
];

// Hash and stage the same adapters. Each checkout supplies its own product code.
export function simulationSources(api: boolean) {
  return api ? [simulationHost, "apps/api/test/simulation"] : [simulationHost];
}

export const simulationBuildArgs = (root: string) => [
  "build",
  "--locked",
  "--profile",
  "simulation",
  "--target-dir",
  join(root, "target"),
  "-p",
  "sync-simulation",
];

const workspacePackage = (name: string) =>
  new RegExp(
    String.raw`^\[\[package\]\]\nname = "${name}"\nversion = "[^"]+"\ndependencies = \[[^\]]+\]`,
    "m",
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
  return { profile, worker, host };
}

/** Pin the simulation host without modifying the checkout's runtime.
 * Older V3 revisions lack the workspace entry. Cargo --locked still rejects
 * any change to their product dependencies. */
export async function stageSimulation(checkout: string, frozen: string, api = false) {
  const inputs = await buildInputs(frozen);
  const update = async (path: string, apply: (text: string) => string) => {
    const file = join(checkout, path);
    const source = await readFile(file, "utf8");
    const output = apply(source);
    if (source !== output) await writeFile(file, output);
  };
  for (const folder of simulationSources(api)) {
    await rm(join(checkout, folder), { recursive: true, force: true });
    await cp(join(frozen, folder), join(checkout, folder), { recursive: true });
  }
  // Path dependencies automatically become workspace members. Redirect the
  // old test consumers in the temporary checkout to avoid two host packages.
  if (existsSync(join(checkout, "tests/simulation/host/Cargo.toml"))) {
    for (const folder of [
      "tests/simulation/explorer",
      "tests/simulation/regressions",
      "tests/contracts/rust",
    ]) {
      const manifest = join(folder, "Cargo.toml");
      if (existsSync(join(checkout, manifest))) {
        await update(manifest, (s) =>
          s.replace(
            /^(sync-simulation-host\s*=\s*\{\s*path\s*=\s*)"(?:\.\.\/host|\.\.\/\.\.\/simulation\/host)"/m,
            '$1"../../../simulation/host"',
          ),
        );
      }
    }
  }
  await update("Cargo.toml", (s) => {
    // Older workspaces register a second host with the same package name.
    // Exclude its runner too so Cargo cannot pull that host back in by path.
    s = s.replace(/^ +"(?:tests\/simulation\/host|simulation\/runner)",? *\n/gm, "");
    for (const member of ["benchmarks/sync/simulation", simulationHost]) {
      if (!s.includes(`"${member}"`))
        s = s.replace(/^members = \[$/m, `members = [\n    "${member}",`);
    }
    return s.includes("[profile.simulation]")
      ? s.replace(/^\[profile\.simulation\]\n[^[]+/m, inputs.profile + "\n\n")
      : s + "\n" + inputs.profile + "\n";
  });
  await update("Cargo.lock", (s) => {
    s = s.replace(workspacePackage("sync-simulation-runner"), "");
    for (const [pattern, entry] of [
      [workerPackage, inputs.worker],
      [hostPackage, inputs.host],
    ] as const) {
      s = pattern.test(s) ? s.replace(pattern, entry) : s + "\n" + entry + "\n";
    }
    return s;
  });
}
