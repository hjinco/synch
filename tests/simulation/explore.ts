// Resolve the same versioned profiles as the benchmark CLI before Rust starts.
// Existing explorer commands and archived traces keep their original defaults.
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import {
  loadProfile,
  resolveProfile,
  seedOverride,
  workerEnvironment,
} from "../../simulation/config/environment";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const split = args.indexOf("--");
if (split < 0) throw new Error("Expected --env NAME -- [--race-edits] SEED [COUNT]");
const { values } = parseArgs({
  args: args.slice(0, split),
  options: {
    seed: { type: "string" },
    env: { type: "string", default: "desktop" },
    network: { type: "string" },
    disk: { type: "string" },
    "memory-mib": { type: "string" },
  },
});
const profile = resolveProfile(loadProfile(values.env), {
  ...values,
  seed: seedOverride(values.seed),
  memoryMiB: values["memory-mib"] === undefined ? undefined : Number(values["memory-mib"]),
});
const config = {
  concurrency: 4,
  readers: 2,
  batchSize: 4,
  memoryMiB: profile.memoryMiB,
  environment: workerEnvironment(profile),
};
const result = spawnSync(
  "cargo",
  [
    "run",
    "--locked",
    "--profile",
    "simulation",
    "-p",
    "sync-simulation-explorer",
    "--",
    "--config-stdin",
    ...args.slice(split + 1),
  ],
  {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    input: JSON.stringify(config),
    stdio: ["pipe", "inherit", "inherit"],
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
