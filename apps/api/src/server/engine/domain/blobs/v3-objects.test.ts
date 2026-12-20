import { describe, expect, it } from "vitest";
import {
  decideReuse,
  validChild,
  validRoot,
  type ObjectSpec,
  type StoredObject,
} from "./v3-objects";

const block = { kind: "block", blobId: "b", sizeBytes: 64 } as const;
const manifest = { ...block, kind: "manifest" } as const;
const page = { ...block, kind: "page" } as const;

describe("v3 object bounds", () => {
  it.each([
    {
      name: "direct block",
      min: 32,
      max: 8_388_640,
      valid: (sizeBytes: number) => validRoot({ ...block, sizeBytes }, null, 0),
    },
    {
      name: "member block",
      min: 33,
      max: 8_388_640,
      valid: (sizeBytes: number) => validChild({ ...block, sizeBytes, intent: "reuse" }, "block"),
    },
    {
      name: "manifest",
      min: 29,
      max: 131_072,
      valid: (sizeBytes: number) => validRoot({ ...manifest, sizeBytes }, "block", 1),
    },
    {
      name: "page",
      min: 29,
      max: 131_072,
      valid: (sizeBytes: number) =>
        validChild({ ...page, sizeBytes, intent: "new", pageMembers: 1 }, "page"),
    },
  ])("checks the exact ciphertext range for a $name", ({ min, max, valid }) => {
    for (const size of [min, max]) expect(valid(size)).toBe(true);
    for (const size of [min - 1, max + 1, min + 0.5, NaN, Infinity])
      expect(valid(size)).toBe(false);
  });

  it("distinguishes direct roots from inline and paged manifests", () => {
    expect(validRoot(block, null, 0)).toBe(true);
    expect(validRoot(block, null, 1)).toBe(false);
    expect(validRoot(block, "block", 1)).toBe(false);
    expect(validRoot(manifest, null, 0)).toBe(false);
    expect(validRoot(page, null, 0)).toBe(false);
    for (const kind of ["block", "page"] as const) {
      const limit = kind === "block" ? 256 : 1024;
      for (const count of [1, limit]) expect(validRoot(manifest, kind, count)).toBe(true);
      for (const count of [0, 1.5, limit + 1]) expect(validRoot(manifest, kind, count)).toBe(false);
    }
  });

  it("only a new page can declare its number of distinct children", () => {
    const fresh = { ...page, intent: "new" } as const;
    for (const pageMembers of [1, 1024])
      expect(validChild({ ...fresh, pageMembers }, "page")).toBe(true);
    for (const pageMembers of [undefined, 0, 1.5, 1025]) {
      expect(validChild({ ...fresh, pageMembers }, "page")).toBe(false);
    }
    expect(validChild({ ...page, intent: "reuse" }, "page")).toBe(true);
    expect(validChild({ ...page, intent: "reuse", pageMembers: 1 }, "page")).toBe(false);
    expect(validChild({ ...block, intent: "new", pageMembers: 1 }, "block")).toBe(false);
    expect(validChild({ ...fresh, pageMembers: 1 }, "block")).toBe(false);
    expect(validChild({ ...block, intent: "reuse" }, "page")).toBe(false);
    expect(validChild({ ...manifest, intent: "new" }, "page")).toBe(false);
  });
});

describe("reuse of a physical object", () => {
  const stored: StoredObject = {
    ...block,
    ownerEntryId: "entry",
    storageGeneration: "generation",
    state: "live",
    pageMembers: null,
    stagedRootGeneration: null,
    deleteAfter: null,
    ioUntil: null,
    cipherSha256: new Uint8Array(32),
  };
  const decide = (row: StoredObject | null, spec: ObjectSpec = block, root?: string) =>
    decideReuse(row, spec, "entry", 100, root);

  it("requires a confirmed object with the same identity, owner, kind and size", () => {
    expect(decide(stored)).toEqual({ kind: "reuse", generation: "generation" });
    for (const result of [
      decide(null),
      decide({ ...stored, blobId: "other" }),
      decide({ ...stored, ownerEntryId: "other" }),
      decide(stored, page),
      decide(stored, { ...block, sizeBytes: 65 }),
      decide({ ...stored, ...manifest }, manifest),
    ])
      expect(result).toEqual({ kind: "reject", code: "object_reuse_mismatch" });
  });

  it("permits staged block sharing only between pages of the same upload", () => {
    const staged = {
      ...stored,
      state: "staged",
      stagedRootGeneration: "first",
      cipherSha256: null,
    } as const;
    expect(decide(staged, block, "first")).toEqual({ kind: "reuse", generation: "generation" });
    for (const result of [
      decide(staged),
      decide(staged, block, "second"),
      decide({ ...staged, ...page, pageMembers: 1 }, page, "first"),
    ])
      expect(result).toEqual({ kind: "reject", code: "object_not_confirmed" });
  });

  it("never revives at the grace deadline or during a deletion retry", () => {
    const pending = { ...stored, state: "pending_delete", deleteAfter: 101 } as const;
    expect(decide(pending)).toEqual({ kind: "revive", generation: "generation" });
    for (const deleteAfter of [null, 99, 100]) {
      expect(decide({ ...pending, deleteAfter })).toEqual({
        kind: "reject",
        code: "object_retired",
      });
    }
    expect(decide({ ...pending, state: "deleting" })).toEqual({
      kind: "reject",
      code: "object_retired",
    });
  });
});
