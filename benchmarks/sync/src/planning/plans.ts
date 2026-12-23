import { isDeepStrictEqual } from "node:util";
import { injection, faultSuffix, type Fault } from "./faults.ts";
import { direct, type Client, type Scenario } from "./profiles.ts";
import {
  choice,
  defaultMemoryMiB,
  disks,
  fingerprint,
  loadProfile,
  networks,
  parseProfile,
  profileLabels,
  resolveProfile,
  seedOverride,
  workerEnvironment,
  workerNetwork,
  type Disk,
  type Network,
  type Profile,
} from "../../../../simulation/config/environment.ts";

import {
  workloads,
  datasets,
  noteBytes,
  attachmentBytes,
  recipe,
  type Workload,
  type Dataset,
} from "../../../../simulation/scenarios/catalog.ts";

const remotes = { memory: true, api: true };

export function datasetSize(plan: Plan) {
  const { notes, attachments } = datasets[plan.dataset];
  return { files: notes + attachments, bytes: notes * noteBytes + attachments * attachmentBytes };
}

const limits = {
  concurrency: [1, 32],
  readers: [1, 64],
  batchSize: [1, 256],
  memoryMiB: [32, 1024],
} as const;
type Knob = keyof typeof limits;
const defaults = { concurrency: 32, readers: 8, batchSize: 32, memoryMiB: defaultMemoryMiB };
export type Plan = Record<Knob, number> & {
  remote?: keyof typeof remotes;
  profile?: Profile;
  profileFingerprint?: string;
  fault?: Fault;
  workload: Workload;
  dataset: Dataset;
  network: Network | "custom";
  disk: Disk | "custom" | "filesystem";
};

const core: Workload[] = [
  "reopen",
  "single-push",
  "single-pull",
  "initial-push",
  "initial-pull",
  "priority",
];
type Case = [Workload, Dataset, Network?];
const suites: Record<string, Case[]> = {
  smoke: [
    ["reopen", "notes-1k"],
    ["single-push", "notes-1k"],
    ["initial-pull", "notes-1k"],
  ],
  core: core.map((work) => [work, "notes-10k"]),
  extended: [
    ["offline", "notes-10k"],
    ["move", "notes-10k"],
    ["initial-push", "mixed", "mobile"],
    ["initial-pull", "mixed", "unstable"],
    ["initial-pull", "notes-50k"],
    ["resume", "notes-1k"],
  ],
  scale: (["notes-10", "notes-1k", "notes-10k", "notes-50k", "notes-100k"] as const).map(
    (dataset) => ["single-push", dataset],
  ),
};

export function environment(plan: Plan) {
  if (plan.disk === "filesystem") throw new Error("Simulation requires a disk model");
  return workerEnvironment(
    plan.profile ??
      parseProfile({
        version: 1,
        network: plan.network,
        disk: plan.disk,
        memoryMiB: plan.memoryMiB,
      }),
  );
}

function supportsOverride(client: Client, key: Knob) {
  return client === "simulation" || (client === "node-wasm" && key === "memoryMiB");
}

export function plannedScenario(plan: Plan, client: Client): Scenario {
  const { workload, dataset, network, disk, concurrency, batchSize, readers, memoryMiB } = plan;
  const definition = workloads[choice(workloads, workload, "workload")];
  const { operation } = definition;
  const { fixture } = datasets[choice(datasets, dataset, "dataset")];
  if (plan.profile !== undefined) {
    const resolved = parseProfile(plan.profile);
    const labels = profileLabels(resolved);
    if (
      client !== "simulation" ||
      plan.profileFingerprint !== fingerprint(resolved) ||
      !isDeepStrictEqual(resolved, plan.profile) ||
      resolved.memoryMiB !== memoryMiB ||
      labels.network !== network ||
      labels.disk !== disk
    ) {
      throw new Error("Profile does not match plan");
    }
  } else {
    if (plan.profileFingerprint !== undefined) throw new Error("Fingerprint requires profile");
    choice(networks, network, "network");
    if (client === "simulation") choice(disks, disk, "disk");
  }
  for (const key of Object.keys(limits) as Knob[]) {
    const [min, max] = limits[key];
    if (!Number.isSafeInteger(plan[key]) || plan[key] < min || plan[key] > max) {
      throw new Error(`${key} must be an integer in ${min}..${max}`);
    }
  }
  const virtual = client === "simulation";
  if (workload === "watch-create" && (client !== "node-wasm" || !dataset.startsWith("notes-"))) {
    throw new Error("watch-create requires --backend wasm and a notes dataset");
  }
  if (plan.remote !== undefined) {
    if (!virtual) throw new Error("--remote requires --backend simulation");
    choice(remotes, plan.remote, "remote");
  }
  if (
    !virtual &&
    (disk !== "filesystem" ||
      (Object.keys(defaults) as Knob[]).some(
        (k) => plan[k] !== defaults[k] && !supportsOverride(client, k),
      ))
  ) {
    throw new Error("Disk models and policy overrides require --backend simulation");
  }
  if (!definition.clients.includes(client))
    throw new Error(workload + " does not support " + client);
  if (client === "rust-native" && network !== "local") {
    throw new Error("Native plans support initial-push and initial-pull on the local network");
  }
  if (workload !== "initial-scan" && workload !== "offline" && readers > 8) {
    throw new Error(
      "Transfer readers are capped at 8. Use --workload initial-scan or offline to vary scan readers up to 64",
    );
  }
  if (!virtual && operation === "reconcile" && memoryMiB !== defaults.memoryMiB)
    throw new Error("Wasm memory overrides require a transfer");
  if (operation === "reconcile" && network !== "local")
    throw new Error("Offline scans require --network local");
  if (
    ["modified", "moved", "foreground"].includes(definition.expect) &&
    !dataset.startsWith("notes-")
  ) {
    throw new Error("Editing and moving require a notes dataset");
  }
  if (
    ["priority", "offline", "move", "resume"].includes(workload) &&
    (dataset === "notes-10" || dataset === "attachments")
  )
    throw new Error("Dataset too small for workload");
  const policy = virtual
    ? `-c${concurrency}-b${batchSize}-r${readers}-m${memoryMiB}`
    : memoryMiB !== defaults.memoryMiB
      ? `-m${memoryMiB}`
      : "";
  const custom =
    network === "custom" ||
    disk === "custom" ||
    plan.profile?.seed !== undefined ||
    plan.profile?.memory ||
    plan.profile?.server;
  const model = custom ? "env-" + plan.profileFingerprint!.slice(0, 12) : `${network}-${disk}`;
  const id = `${workload}-${dataset}-${model}${policy}${plan.remote === "api" ? "-api" : ""}${faultSuffix(plan, client)}`;
  const scenario: Scenario = { ...direct, id, operation, fixture, plan };
  if (definition.saves) scenario.priorityEdits = definition.saves;
  if (!virtual && network !== "local") {
    const link = workerNetwork(networks[choice(networks, network, "network")]);
    scenario.bandwidth = link.links.map((step) => ({
      afterMs: step.afterMs,
      bytesPerSecond: operation === "push" ? step.upload : step.download,
    }));
    scenario.uploadDelayMs =
      scenario.downloadDelayMs =
      scenario.commitDelayMs =
      scenario.pageDelayMs =
        link.rttMs;
  }
  return scenario;
}

export interface PlanArgs {
  fault?: string;
  "fault-at"?: string;
  env?: string;
  seed?: string;
  remote?: string;
  suite?: string;
  scenario?: string;
  workload?: string;
  dataset?: string;
  network?: string;
  disk?: string;
  concurrency?: string;
  readers?: string;
  "batch-size"?: string;
  "memory-mib"?: string;
  sweep?: string;
}

const knobs = {
  concurrency: "concurrency",
  readers: "readers",
  "batch-size": "batchSize",
  "memory-mib": "memoryMiB",
} as const;

export function plans(args: PlanArgs, client: Client): Scenario[] {
  const virtual = client === "simulation";
  if (args.scenario || (args.suite && args.workload))
    throw new Error("Choose a suite, scenario or workload");
  const cases: Case[] = args.workload
    ? [
        [
          choice(workloads, args.workload, "workload"),
          choice(datasets, args.dataset ?? "notes-10k", "dataset"),
        ],
      ]
    : suites[choice(suites, args.suite ?? "smoke", "simulation suite")];
  if (!args.workload && (args.dataset || args.sweep))
    throw new Error("--dataset and --sweep require --workload");
  const fault = injection(args.fault, args["fault-at"]);
  if (args.fault !== undefined && (!virtual || !args.workload))
    throw new Error("--fault requires a simulation --workload");
  if (!virtual && args.remote !== undefined)
    throw new Error("--remote requires --backend simulation");
  const remote = virtual ? { remote: choice(remotes, args.remote ?? "memory", "remote") } : {};
  if (!virtual && args.env !== undefined) throw new Error("--env requires --backend simulation");
  if (!virtual && args.seed !== undefined) throw new Error("--seed requires --backend simulation");
  const seed = seedOverride(args.seed);
  const sources = (args.env ?? "desktop").split(",");
  if (sources.length > 30 || sources.some((s) => !s))
    throw new Error("Expected 1..30 environments");
  const bases = virtual ? sources.map(loadProfile) : [undefined];
  const policy = { ...defaults };
  let overrideBudget = args["memory-mib"] !== undefined;
  for (const name of Object.keys(knobs) as (keyof typeof knobs)[]) {
    if (args[name] === undefined) continue;
    if (!supportsOverride(client, knobs[name]))
      throw new Error("--" + name + " requires --backend simulation");
    policy[knobs[name]] = Number(args[name]);
  }
  let policies = [policy];
  if (args.sweep !== undefined) {
    const [name, values, extra] = args.sweep.split("=");
    const key = choice(knobs, name, "sweep");
    if (!virtual || args[key] !== undefined || extra !== undefined || !values)
      throw new Error("Invalid or conflicting --sweep");
    if (key === "memory-mib") overrideBudget = true;
    const workload = cases[0][0];
    if (
      workload === "reopen" ||
      (workload === "initial-scan" && (key === "batch-size" || key === "concurrency")) ||
      (key === "readers" &&
        !["initial-scan", "initial-push", "priority", "offline"].includes(workload))
    ) {
      throw new Error(`${name} does not tune measured work in ${workload}`);
    }
    const numbers = values.split(",").map(Number);
    if (numbers.length < 2 || numbers.length > 30 || new Set(numbers).size !== numbers.length)
      throw new Error("Sweep needs 2..30 distinct values");
    policies = numbers.map((n) => ({ ...policy, [knobs[key]]: n }));
  }
  const groups = new Map<string, Scenario>();
  for (const [workload, dataset, preset] of cases) {
    for (const base of bases)
      for (const p of policies) {
        const offline = workloads[workload].operation === "reconcile";
        const network =
          offline && (!args.workload || args.network === undefined)
            ? "local"
            : (args.network ?? (args.env === undefined ? preset : undefined));
        let scenario: Scenario;
        if (base) {
          const profile = resolveProfile(base, {
            network,
            seed,
            disk: args.disk,
            memoryMiB: overrideBudget ? p.memoryMiB : undefined,
          });
          scenario = plannedScenario(
            {
              workload,
              dataset,
              profile,
              profileFingerprint: fingerprint(profile),
              ...profileLabels(profile),
              ...remote,
              ...fault,
              ...p,
              memoryMiB: profile.memoryMiB,
            },
            client,
          );
        } else {
          if (args.disk && args.disk !== "filesystem")
            throw new Error("Virtual disk requires --backend simulation");
          scenario = plannedScenario(
            {
              workload,
              dataset,
              network: choice(networks, network ?? "local", "network"),
              disk: "filesystem",
              ...p,
            },
            client,
          );
        }
        // Different networks can yield the same local scan in a suite.
        if (groups.has(scenario.id)) {
          if (offline && !args.workload && isDeepStrictEqual(groups.get(scenario.id), scenario))
            continue;
          throw new Error("Duplicate resolved environment for " + scenario.id);
        }
        groups.set(scenario.id, scenario);
        if (groups.size > 30)
          throw new Error("Select at most 30 environment and policy combinations");
      }
  }
  return [...groups.values()];
}

export function changedFiles(scenario: Scenario, count: number) {
  return recipe(scenario)?.changed ?? count;
}
