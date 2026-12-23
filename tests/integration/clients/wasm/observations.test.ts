import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  checkedReplica,
  expectReplicas,
  type ReplicaObservation,
} from "../../../harness/observations";

const files = new Map([
  ["a.md", Buffer.from("same")],
  ["b.md", Buffer.from("same")],
]);
const hash = createHash("sha256").update("same").digest("hex");
const a = { path: "a.md", id: "first", hash };
const b = { path: "b.md", id: "second", hash };
const clean: ReplicaObservation = {
  name: "writer",
  cursor: 2,
  pending: false,
  recovering: false,
  files,
  entries: [a, b],
};

it("matches identities across observers even when the bytes are identical", () => {
  const reader = { ...clean, name: "reader", entries: [b, a] };
  expect(expectReplicas([clean, reader], files, 2)).toEqual(
    new Map([
      ["a.md", a.id],
      ["b.md", b.id],
    ]),
  );
  const swapped = [
    { ...a, id: b.id },
    { ...b, id: a.id },
  ];
  expect(() => expectReplicas([clean, { ...reader, entries: swapped }], files)).toThrow();
  expect(() => expectReplicas([clean, { ...reader, cursor: 1 }], files)).toThrow();
  expect(() => expectReplicas([clean, reader], files, 3)).toThrow();
  expect(() => expectReplicas([], files)).toThrow();
});

it("rejects missing, duplicate, stale and orphaned local ownership", () => {
  for (const entries of [
    [a],
    [a, b, a],
    [a, { ...b, id: a.id }],
    [a, { ...b, hash: null }],
    [a, { ...b, hash: "old" }],
    [a, b, { ...b, path: "removed.md", id: "gone" }],
  ])
    expect(() => checkedReplica({ ...clean, entries })).toThrow();
  const index = new Map([
    ["a.md", b.id],
    ["b.md", a.id],
  ]);
  expect(() => checkedReplica({ ...clean, index })).toThrow("unexpected local entry at a.md");
});

it("rejects unfinished work even when all visible files already agree", () => {
  for (const state of [{ pending: true }, { recovering: true }, { inFlight: true }]) {
    expect(() => expectReplicas([clean, { ...clean, ...state }], files)).toThrow("unfinished sync");
  }
});

it("limits the legacy exception to recorded conflict copies during stability checks", () => {
  const index = new Map([
    ["a.md", a.id],
    ["b.md", null],
  ]);
  const replica = { ...clean, index, entries: [{ ...a, legacy: true, hash: null }] };
  expect(() => expectReplicas([replica], files)).toThrow("missing local entry at b.md");
  expect(() => checkedReplica(replica, new Set(["other.md"]))).toThrow(
    "missing local entry at b.md",
  );
  expect(checkedReplica(replica, new Set(["b.md"])).ids).toEqual(new Map([["a.md", a.id]]));
});
