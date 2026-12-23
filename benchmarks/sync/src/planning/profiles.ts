import type { Plan } from "./plans.ts";
import type { Operation } from "../../../../simulation/scenarios/catalog.ts";
export type { Client } from "../../../../simulation/scenarios/catalog.ts";
export const smokeIds = ["pull-notes-no-delay", "push-mixed-no-delay"];
export type Runtime = "self-host" | "cloudflare" | "simulation";
export const reconcileIds = [
  "initial-notes-1k",
  "initial-notes-10k",
  "initial-notes-50k",
  "initial-attachments",
  "initial-mixed",
  "reopen-unchanged-10k",
] as const;
export type ScanWidths = { hash: number; metadata: number };
export type Scenario = {
  plan?: Plan;
  widths?: ScanWidths;
  priorityEdits?: number;
  localWork?: "cpu" | "disk" | "combined" | "read-ahead";
  id: string;
  version: 1;
  fixture:
    | (typeof reconcileIds)[number]
    | "initial-notes-10"
    | "initial-notes-100k"
    | "attachment"
    | "bulk"
    | "notes"
    | "mixed"
    | "large"
    | "large-batch";
  operation: Operation;
  bandwidth?: import("../measurement/bandwidth").BandwidthStep[];
  pageDelayMs: number;
  downloadDelayMs: number;
  uploadDelayMs: number;
  commitDelayMs: number;
  attachmentDelayMs: number;
};
export const direct = {
  version: 1 as const,
  pageDelayMs: 0,
  downloadDelayMs: 0,
  uploadDelayMs: 0,
  commitDelayMs: 0,
  attachmentDelayMs: 0,
};
export const scenarios: Scenario[] = [
  { ...direct, id: "initial-pull-1GiB", fixture: "bulk", operation: "pull" },
  { ...direct, id: "incremental-pull-64MiB", fixture: "bulk", operation: "incremental" },
  { ...direct, id: "queued-push-1GiB", fixture: "bulk", operation: "push" },
  ...[0, 40, 120].map((ms) => ({
    ...direct,
    id: ms ? `pull-notes-page-${ms}ms` : "pull-notes-no-delay",
    fixture: "notes" as const,
    operation: "pull" as const,
    pageDelayMs: ms,
    downloadDelayMs: ms ? 5 : 0,
  })),
  { ...direct, id: "push-mixed-no-delay", fixture: "mixed", operation: "push" },
  {
    ...direct,
    id: "push-mixed-latency",
    fixture: "mixed",
    operation: "push",
    uploadDelayMs: 40,
    commitDelayMs: 40,
  },
  {
    ...direct,
    id: "push-mixed-slow-attachment",
    fixture: "mixed",
    operation: "push",
    uploadDelayMs: 40,
    commitDelayMs: 40,
    attachmentDelayMs: 800,
  },
];
for (const operation of ["pull", "push"] as const) {
  for (const varying of [false, true]) {
    scenarios.push({
      ...direct,
      id: `${operation}-mixed-bandwidth-${varying ? "drop" : "2MiB"}`,
      fixture: "mixed",
      operation,
      uploadDelayMs: 40,
      downloadDelayMs: 40,
      bandwidth: varying
        ? [
            { afterMs: 0, bytesPerSecond: 2 * 1024 ** 2 },
            { afterMs: 1_000, bytesPerSecond: 512 * 1024 },
          ]
        : [{ afterMs: 0, bytesPerSecond: 2 * 1024 ** 2 }],
    });
  }
}
for (const fixture of ["large", "large-batch"] as const) {
  for (const operation of ["push", "pull"] as const) {
    scenarios.push({ ...direct, id: `${operation}-${fixture}`, fixture, operation });
  }
}
export const directScenario = {
  ...direct,
  id: "setup",
  fixture: "notes",
  operation: "push",
} satisfies Scenario;
export function isMemoryScenario(s: Scenario) {
  return s.fixture === "large" || s.fixture === "large-batch";
}

const reconcileScenarios: Scenario[] = reconcileIds.map((id) => ({
  ...direct,
  id,
  fixture: id,
  operation: "reconcile",
}));

// Vary one concurrency limit at a time on the same 10k-file fixture.
export const tuningScenarios: Scenario[] = [
  ...[4, 8, 16, 32, 64].map((hash) => ({ hash, metadata: 8 })),
  ...[1, 2, 4, 16, 32].map((metadata) => ({ hash: 8, metadata })),
].map((widths) => ({
  ...direct,
  id: `tune-10k-h${widths.hash}-m${widths.metadata}`,
  fixture: "initial-notes-10k",
  operation: "reconcile",
  widths,
}));

export const schedulingScenarios: Scenario[] = (["push", "pull"] as const).map((operation) => ({
  ...direct,
  id: `${operation}-mixed-adaptive`,
  fixture: "mixed",
  operation,
  uploadDelayMs: 40,
  downloadDelayMs: 40,
  ...(operation === "pull"
    ? {
        bandwidth: [
          { afterMs: 0, bytesPerSecond: 2 * 1024 ** 2 },
          { afterMs: 1000, bytesPerSecond: 512 * 1024 },
          { afterMs: 2500, bytesPerSecond: 4 * 1024 ** 2 },
        ],
      }
    : {}),
}));

export function isSchedulingScenario(id: string) {
  return schedulingScenarios.some((s) => s.id === id);
}

export const localScenarios: Scenario[] = (["cpu", "disk", "combined", "read-ahead"] as const).map(
  (localWork) => ({
    ...direct,
    id: `local-${localWork}-adaptive`,
    fixture: "mixed",
    operation: "push",
    localWork,
    uploadDelayMs: localWork === "combined" ? 40 : 0,
  }),
);

// Reuse the scan fixtures with an empty remote (push) or an empty client (pull).
// Keep expensive and shaped runs opt-in, separate from the default smoke suite.
export const initialSync: Scenario[] = (["push", "pull"] as const).flatMap((operation) =>
  (["initial-notes-1k", "initial-notes-10k", "initial-notes-50k", "initial-mixed"] as const).map(
    (fixture) => ({ ...direct, operation, fixture, id: `${operation}-${fixture}` }),
  ),
);

export const initialLatency: Scenario[] = [
  {
    ...direct,
    id: "push-initial-priority",
    operation: "push",
    fixture: "initial-notes-1k",
    uploadDelayMs: 40,
    commitDelayMs: 40,
    priorityEdits: 20,
  },
  {
    ...direct,
    id: "pull-initial-latency",
    operation: "pull",
    fixture: "initial-notes-1k",
    downloadDelayMs: 40,
    pageDelayMs: 40,
  },
];

// A 50k transfer can exceed the default five-minute worker deadline on
// slower disks. Apply the same ceiling to the seed and verification devices.
export function workerTimeoutMs(scenario: Scenario) {
  // Pre-index clients can read the growing pending queue on every create.
  if (scenario.plan?.workload === "watch-create") {
    if (scenario.fixture === "initial-notes-100k") return 24 * 60 * 60_000;
    if (scenario.fixture === "initial-notes-50k") return 10 * 60 * 60_000;
    if (scenario.fixture === "initial-notes-10k") return 60 * 60_000;
  }
  const large =
    (scenario.fixture === "initial-notes-50k" || scenario.fixture === "initial-notes-100k") &&
    scenario.operation !== "reconcile";
  // Fault verification runs an independent control on the same fixture.
  return (large ? 20 : 5) * 60_000 * (scenario.plan?.fault ? 2 : 1);
}

export function selectScenarios(suite: string, id?: string) {
  if (
    ![
      "initial-all",
      "initial-sync",
      "initial-latency",
      "local",
      "scheduling",
      "reconcile-tuning",
      "reconcile",
      "smoke",
      "quick",
      "full",
      "bandwidth",
      "memory",
    ].includes(suite)
  ) {
    throw new Error(`Unknown suite: ${suite}`);
  }
  if (id) {
    const selected = [
      ...scenarios,
      ...initialSync,
      ...initialLatency,
      ...reconcileScenarios,
      ...tuningScenarios,
      ...schedulingScenarios,
      ...localScenarios,
    ].find((s) => s.id === id);
    if (!selected) throw new Error(`Unknown scenario: ${id}`);
    return [selected];
  }
  if (suite === "initial-all") return [...initialSync, ...initialLatency];
  if (suite === "initial-sync") return initialSync.filter((s) => s.fixture === "initial-notes-10k");
  if (suite === "initial-latency") return initialLatency;
  if (suite === "local") return localScenarios;
  if (suite === "scheduling") return schedulingScenarios;
  if (suite === "reconcile-tuning") return tuningScenarios;
  if (suite === "reconcile") return reconcileScenarios;
  if (suite === "smoke") return scenarios.filter((s) => smokeIds.includes(s.id));
  if (suite === "memory") return scenarios.filter(isMemoryScenario);
  return scenarios
    .filter((s) => !isMemoryScenario(s))
    .filter(
      (s) =>
        suite === "full" ||
        (suite === "bandwidth" ? !!s.bandwidth : s.fixture !== "bulk" && !s.bandwidth),
    );
}
