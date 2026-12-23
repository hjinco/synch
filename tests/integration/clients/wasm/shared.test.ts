import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import contract from "../../../contracts/schema/scenario-contract.json";
import { action, parseScenarios } from "../../../contracts/typescript/schema";
import { generatedFile, rustActions } from "../../../contracts/typescript/generate-actions";
import {
  executeActions,
  sharedScenarios,
  type TestDevice,
} from "../../../contracts/typescript/runner";

it("keeps Rust actions in sync with the scenario schema", () => {
  const allowed = [...contract.offline, ...contract.togetherOnly, ...contract.automatic.flat()];
  expect([...new Set(allowed)].sort()).toEqual(action.options.map((o) => o.shape.op.value).sort());
  expect(readFileSync(generatedFile, "utf8"), "Run pnpm -C tests generate:actions").toBe(
    rustActions(),
  );
});

it("checks every shared action for missing and unexpected fields", () => {
  const examples = new Map(
    sharedScenarios.flatMap((s) => s.actions.map((a) => [a.op, a] as const)),
  );
  expect([...examples.keys()].sort()).toEqual(action.options.map((o) => o.shape.op.value).sort());
  for (const example of examples.values()) {
    expect(action.safeParse({ ...example, typo: true }).success).toBe(false);
    for (const key of Object.keys(example)) {
      const incomplete = { ...example };
      Reflect.deleteProperty(incomplete, key);
      expect(action.safeParse(incomplete).success).toBe(false);
    }
  }
});

it("shared sync rejects ambiguous names, paths, identities and invalid actions", () => {
  const file = { path: "note.md", content: "before" };
  const saved = { path: file.path, content: [0, 255], from: file.path };
  const write = { op: "write", device: "b", path: file.path, content: saved.content } as const;
  const scenario = {
    name: "save",
    initial: [file],
    actions: [write],
    sync: "b-first" as const,
    changes: 1,
    expected: [saved],
  };
  expect(parseScenarios([scenario])).toEqual([
    { ...scenario, devices: ["a", "b"], sync: ["b", "a"], legacy: false },
  ]);
  expect(() => parseScenarios([])).toThrow();
  expect(() => parseScenarios([scenario, scenario])).toThrow("Duplicate scenario");
  const during = { ...write, op: "writeDuringCommit", sender: "c" };
  for (const invalid of [
    { devices: 1 },
    { devices: 2.5 },
    { devices: 1000000000 },
    { devices: ["a"] },
    { devices: ["a", "b", "b"] },
    { devices: ["a", "b", " "] },
    { devices: ["a", "c"] },
    { sync: [] },
    { sync: ["a"] },
    { sync: ["b", "b"] },
    { sync: ["b", "c"] },
    { sync: ["b", "a", "c"] },
    { sync: { together: null } },
    { sync: "together", actions: [during] },
    { sync: "together", actions: [{ ...during, sender: "b" }] },
    { actions: [{ ...during, sender: "a" }] },
    { name: "all" },
    { changes: -1 },
    { sync: "later" },
    { actions: [] },
    { initial: [file, file] },
    { expected: [saved, saved] },
    { unknown: true },
    { expected: [{ ...saved, from: "missing.md" }] },
    { expected: [saved, { ...saved, path: "second.md" }] },
    { actions: [{ ...write, op: "misspelled" }] },
    { actions: [{ ...write, op: "writeUnnoticed" }] },
    { actions: [{ op: "manualSync", device: "a" }] },
    { actions: [{ op: "reopenDuringTransfer", device: "a", transfer: "commit" }] },
    { actions: [{ op: "reopenDuringTransfer", device: "a", transfer: { upload: null } }] },
    { sync: "automatic", actions: [{ op: "reopen", device: "a" }] },
    { sync: "automatic", actions: [write, write] },
    { sync: "automatic", actions: [write, { op: "manualSync", device: "b" }] },
    {
      sync: "automatic",
      actions: [
        { ...write, op: "writeUnnoticed" },
        { op: "manualSync", device: "a" },
      ],
    },
    { actions: [{ ...write, device: "c" }] },
    { actions: [{ ...write, device: { a: null } }] },
    { actions: [{ ...write, path: "" }] },
    { actions: [{ ...write, content: [-1] }] },
    { actions: [{ ...write, content: [0.5] }] },
    { actions: [{ ...write, content: [256] }] },
    { actions: [{ ...write, to: "typo.md" }] },
  ]) {
    expect(() => parseScenarios([{ ...scenario, ...invalid }])).toThrow();
  }
});

it("resolves shorthand and named devices in the requested order", () => {
  const sample = {
    name: "ordered",
    initial: [],
    expected: [],
    changes: 0,
    actions: [{ op: "reopen", device: "b" }],
  };
  expect(parseScenarios([{ ...sample, devices: 4, sync: "b-first" }])[0].sync).toEqual([
    "b",
    "a",
    "c",
    "d",
  ]);
  const devices = Array.from({ length: 40 }, (_, index) => "peer-" + index);
  const sync = [...devices].reverse();
  const actions = [{ op: "reopen", device: sync[0] }];
  expect(parseScenarios([{ ...sample, devices, actions, sync }])[0]).toMatchObject({
    devices,
    sync,
  });
});

it("keeps the shared sync automatic samples dependent on one observed save", () => {
  for (const [name, count, writer] of [
    ["automatic-save", 2, 0],
    ["four-automatic-replicas", 4, 3],
  ] as const) {
    const scenario = sharedScenarios.find((s) => s.name === name)!;
    expect(scenario.devices).toHaveLength(count);
    expect(scenario.sync).toBe("automatic");
    expect(scenario.actions).toHaveLength(1);
    expect(scenario.actions[0]).toMatchObject({ op: "write", device: scenario.devices[writer] });
    expect(scenario.changes).toBe(1);
  }
});

it("validates the whole shared sync schedule before any device changes", async () => {
  const saved: string[] = [];
  const device: TestDevice = {
    async write(path) {
      saved.push(path);
    },
    async writeUnnoticed() {},
    async rename() {},
    async remove() {},
    async manualSync() {},
    async reopen() {},
  };
  const [scenario] = parseScenarios([
    {
      name: "join",
      initial: [],
      expected: [],
      changes: 2,
      sync: "together",
      actions: [
        { op: "write", device: "a", path: "first.md", content: "first" },
        { op: "writeDuringCommit", sender: "a", device: "b", path: "second.md", content: "next" },
      ],
    },
  ]);
  const devices = new Map([["a", device]]);
  await expect(executeActions(scenario, devices)).rejects.toThrow("join: missing device b");
  devices.set("b", device);
  await expect(executeActions(scenario, devices)).rejects.toThrow(
    "action 2 (b writeDuringCommit): a cannot control transfers",
  );
  expect(saved).toEqual([]);
});

it("reports the shared sync action and keeps the original failure", async () => {
  const [scenario] = parseScenarios([
    {
      name: "drafts",
      initial: [],
      expected: [],
      changes: 0,
      sync: "a-first",
      actions: [
        { op: "write", device: "a", path: "note.md", content: [0, 255] },
        { op: "reopen", device: "b" },
        { op: "delete", device: "a", path: "note.md" },
      ],
    },
  ]);
  const saved = new Map<string, Uint8Array>();
  const failure = new Error("unavailable");
  const device: TestDevice = {
    async write(path, bytes) {
      saved.set(path, bytes);
    },
    async writeUnnoticed() {},
    async rename() {},
    async manualSync() {},
    async reopen() {
      throw failure;
    },
    async remove(path) {
      saved.delete(path);
    },
  };
  await expect(
    executeActions(
      scenario,
      new Map([
        ["a", device],
        ["b", device],
      ]),
    ),
  ).rejects.toMatchObject({
    message: "drafts: action 2 (b reopen) failed",
    cause: failure,
  });
  expect(saved.get("note.md")).toEqual(Uint8Array.of(0, 255));
});
