import { direct, type Client, type Scenario } from "./profiles.ts";

const MiB = 1024 ** 2;
const link = (afterMs: number, up: number, down: number) => ({
  afterMs,
  upload: up * MiB,
  download: down * MiB,
});
const networks = {
  local: { rttMs: 0, links: [link(0, 1024, 1024)] },
  broadband: { rttMs: 20, links: [link(0, 20, 100)] },
  satellite: { rttMs: 600, links: [link(0, 20, 100)] },
  mobile: { rttMs: 120, links: [link(0, 2, 10)] },
  unstable: { rttMs: 40, links: [link(0, 2, 2), link(1000, 0.5, 0.5), link(2500, 4, 4)] },
};
const disks = {
  memory: { statMs: 0, readMs: 0, writeMs: 0, diskBytesPerSecond: 4096 * MiB },
  fast: { statMs: 0.05, readMs: 0.2, writeMs: 0.5, diskBytesPerSecond: 500 * MiB },
  slow: { statMs: 0.5, readMs: 4, writeMs: 8, diskBytesPerSecond: 40 * MiB },
};
const datasets = {
  "notes-10": "initial-notes-10",
  "notes-1k": "initial-notes-1k",
  "notes-10k": "initial-notes-10k",
  "notes-50k": "initial-notes-50k",
  "notes-100k": "initial-notes-100k",
  mixed: "mixed",
  attachments: "attachment",
} as const;
export const noteCounts = {
  "initial-notes-10": 10,
  "initial-notes-1k": 1_000,
  "initial-notes-10k": 10_000,
  "initial-notes-50k": 50_000,
  "initial-notes-100k": 100_000,
} as const;

export function datasetSize(plan: Plan) {
  const kind = datasets[plan.dataset];
  const notes = kind === "mixed" ? 240 : kind === "attachment" ? 0 : noteCounts[kind];
  const attachments = kind === "mixed" || kind === "attachment" ? 1 : 0;
  return { files: notes + attachments, bytes: notes * 4096 + attachments * 8 * MiB };
}

const operations = {
  "initial-pull": "pull",
  "initial-push": "push",
  "initial-scan": "reconcile",
  reopen: "reconcile",
  "single-pull": "incremental",
  "single-push": "push",
  priority: "push",
  offline: "push",
  move: "push",
  resume: "pull",
  "watch-create": "push",
} as const;
type Workload = keyof typeof operations;
type Dataset = keyof typeof datasets;
type Network = keyof typeof networks;
type Disk = keyof typeof disks;

const limits = {
  concurrency: [1, 32],
  readers: [1, 64],
  batchSize: [1, 256],
  memoryMiB: [32, 1024],
} as const;
type Knob = keyof typeof limits;
const defaults = { concurrency: 32, readers: 8, batchSize: 32, memoryMiB: 512 };
export type Plan = Record<Knob, number> & {
  workload: Workload;
  dataset: Dataset;
  network: Network;
  disk: Disk | "filesystem";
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
  return { ...networks[plan.network], ...disks[plan.disk] };
}

function choice<T extends object>(map: T, value: string, name: string): keyof T & string {
  if (typeof value !== "string" || !Object.hasOwn(map, value))
    throw new Error(`Unknown ${name} ${value}. Choose ${Object.keys(map).join(", ")}`);
  return value as keyof T & string;
}

function supportsOverride(client: Client, key: Knob) {
  return client === "simulation" || (client === "node-wasm" && key === "memoryMiB");
}

export function plannedScenario(plan: Plan, client: Client): Scenario {
  const { workload, dataset, network, disk, concurrency, batchSize, readers, memoryMiB } = plan;
  const operation = operations[choice(operations, workload, "workload")];
  const fixture = datasets[choice(datasets, dataset, "dataset")];
  const link = networks[choice(networks, network, "network")];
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
  if (virtual) choice(disks, disk, "disk");
  else if (
    disk !== "filesystem" ||
    (Object.keys(defaults) as Knob[]).some(
      (k) => plan[k] !== defaults[k] && !supportsOverride(client, k),
    )
  ) {
    throw new Error("Disk models and policy overrides require --backend simulation");
  }
  if (
    client === "rust-native" &&
    (network !== "local" || !["initial-push", "initial-pull"].includes(workload))
  ) {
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
    ["single-push", "single-pull", "offline", "move"].includes(workload) &&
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
  const id = `${workload}-${dataset}-${network}-${disk}${policy}`;
  const scenario: Scenario = { ...direct, id, operation, fixture, plan };
  if (workload === "priority") scenario.priorityEdits = 20;
  if (!virtual && network !== "local") {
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
          choice(operations, args.workload, "workload"),
          choice(datasets, args.dataset ?? "notes-10k", "dataset"),
        ],
      ]
    : suites[choice(suites, args.suite ?? "smoke", "simulation suite")];
  if (!args.workload && (args.dataset || args.sweep))
    throw new Error("--dataset and --sweep require --workload");
  const policy = { ...defaults };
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
  return cases.flatMap(([workload, dataset, preset]) =>
    policies.map((p) => {
      const offline = operations[workload] === "reconcile";
      const network =
        offline && !args.workload
          ? "local"
          : choice(
              networks,
              args.network ?? preset ?? (offline || !virtual ? "local" : "broadband"),
              "network",
            );
      const disk = virtual ? choice(disks, args.disk ?? "fast", "disk") : "filesystem";
      if (!virtual && args.disk && args.disk !== disk)
        throw new Error("Virtual disk requires --backend simulation");
      return plannedScenario({ workload, dataset, network, disk, ...p }, client);
    }),
  );
}

export function changedFiles(scenario: Scenario, count: number) {
  switch (scenario.plan?.workload) {
    case "single-pull":
    case "single-push":
      return 1;
    case "move":
      return 1000;
    case "offline":
      return 100;
    case "reopen":
      return 0;
    default:
      return count;
  }
}
