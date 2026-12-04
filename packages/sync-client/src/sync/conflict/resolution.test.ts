import { expect, it } from "vitest";
import { comparePendingChange, needsConflictCopy, pendingPaths } from "./resolution";

const pending = { entryId: "a", op: "upsert" } as const;
const metadata = { path: "a.md", hash: "h" };
const incoming = { state: { entryId: "a", deleted: false }, metadata, finalPath: "a.md", hash: "h" };

it("requires disk verification for matching content at the same destination", () => {
  expect(comparePendingChange(pending, metadata, incoming)).toBe("verify-file");
  expect(comparePendingChange(pending, metadata, { ...incoming, finalPath: "b.md" })).toBe("conflict");
  expect(comparePendingChange({ ...pending, entryId: "b" }, metadata, incoming)).toBe("conflict");
});

it("does not consume another entry's edit at a deleted path", () => {
  expect([...pendingPaths(true, "old.md", "now.md")]).toEqual(["now.md"]);
  const deleted = { ...incoming, state: { entryId: "a", deleted: true }, finalPath: null };
  expect(comparePendingChange({ ...pending, op: "delete" }, metadata, deleted)).toBe("same-delete");
  expect(comparePendingChange(pending, metadata, deleted)).toBe("conflict");
});

it("only copies pending content when fallback policy permits it", () => {
  expect(needsConflictCopy(undefined, "upsert")).toBe(true);
  expect(needsConflictCopy("prefer-remote", "upsert")).toBe(false);
  expect(needsConflictCopy("conflict-copy", "delete")).toBe(false);
});
