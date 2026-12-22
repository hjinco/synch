import { expect, it } from "bun:test";
import { parseScenarios } from "../../harness/scenarios";

it("shared sync rejects ambiguous names, paths, identities and invalid actions", () => {
  const file = { path: "note.md", content: "before" };
  const saved = { path: file.path, content: [0, 255], from: file.path };
  const write = { op: "write", device: "b", path: file.path, content: saved.content } as const;
  const scenario = {
    name: "save", initial: [file], actions: [write], sync: "b-first" as const, changes: 1, expected: [saved],
  };
  expect(parseScenarios([scenario])).toEqual([{ ...scenario, legacy: false }]);
  expect(() => parseScenarios([])).toThrow();
  expect(() => parseScenarios([scenario, scenario])).toThrow("Duplicate scenario");
  for (const invalid of [
    { name: "all" }, { changes: -1 }, { sync: "later" }, { actions: [] },
    { initial: [file, file] }, { expected: [saved, saved] }, { unknown: true },
    { expected: [{ ...saved, from: "missing.md" }] },
    { expected: [saved, { ...saved, path: "second.md" }] },
    { actions: [{ ...write, op: "misspelled" }] },
    { actions: [{ ...write, op: "writeUnnoticed" }] },
    { actions: [{ op: "manualSync", device: "a" }] },
    { sync: "automatic", actions: [{ op: "reopen", device: "a" }] },
    { sync: "automatic", actions: [write, write] },
    { sync: "automatic", actions: [write, { op: "manualSync", device: "b" }] },
    { sync: "automatic", actions: [{ ...write, op: "writeUnnoticed" }, { op: "manualSync", device: "a" }] },
    { actions: [{ ...write, device: "c" }] },
    { actions: [{ ...write, path: "" }] },
    { actions: [{ ...write, content: [256] }] },
    { actions: [{ ...write, to: "typo.md" }] },
  ]) {
    expect(() => parseScenarios([{ ...scenario, ...invalid }])).toThrow();
  }
});
