import catalog from "./catalog.json" with { type: "json" };
export type Client = "node-wasm" | "rust-native" | "simulation";
export type Operation = "reconcile" | "pull" | "incremental" | "push";
type Fixture = `initial-${Extract<Dataset, `notes-${string}`>}` | "mixed" | "attachment" | "blocks" | "blocks-tail" | "blocks-note";

if (catalog.version !== 1) throw new Error("Unsupported shared scenario catalog");

export type Dataset = keyof typeof catalog.datasets;
export type Workload = keyof typeof catalog.workloads;
export type ScenarioRecipe = {
  operation: Operation;
  clients: Client[];
  devices: ("client" | "source" | "receiver" | "peer")[];
  setup: "populate" | "checkpoint" | "queue" | "seed" | "local-edit" | "remote-edit" | "move";
  measure: ("scan" | "push" | "pull" | "pull-with-edit" | "observe" | "priority-push" | "rename" | "interrupt" | "restart" | "watch-create")[];
  trigger?: "first-note" | "first-upload" | "spread" | "one-third";
  expect: "pending" | "clean" | "modified" | "moved" | "foreground";
  changed?: number;
  saves?: number;
};

// The Rust host deserializes the same checked-in catalog into closed enums.
// No file or action from a report can inject a new operation.
export const workloads = catalog.workloads as Record<Workload, ScenarioRecipe>;
export const datasets = catalog.datasets as Record<Dataset, { fixture: Fixture; notes: number; attachments: number; attachmentBytes?: number }>;
export const { noteBytes, attachmentBytes } = catalog;

export function recipe(scenario: { plan?: { workload: Workload } }) {
  return scenario.plan && workloads[scenario.plan.workload];
}

export function triggerAt(trigger: "one-third" | "spread", count: number, index = 0, saves = 0) {
  return trigger === "one-third" ? Math.floor(count / 3) : Math.floor((index + 1) * count / (saves + 1));
}
