import { describe, expect, it } from "vitest";

import { encodeUtf8, hashBytes, parseSyncedEntryMetadata } from "./content";

describe("hashBytes", () => {
  it("returns SHA-256 hex digests", async () => {
    await expect(hashBytes(encodeUtf8("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("parseSyncedEntryMetadata", () => {
  it("parses metadata with a hash", () => {
    expect(
      parseSyncedEntryMetadata(JSON.stringify({ path: "Folder/file.md", hash: "hash-1" })),
    ).toEqual({
      path: "Folder/file.md",
      hash: "hash-1",
    });
  });

  it("rejects metadata without a hash", () => {
    expect(() =>
      parseSyncedEntryMetadata(JSON.stringify({ path: "Folder/file.md" })),
    ).toThrow();
  });

  it("preserves path whitespace for portable-path validation", () => {
    expect(parseSyncedEntryMetadata('{"path":"Notes/note.md ","hash":"hash"}')).toMatchObject({
      path: "Notes/note.md ",
    });
  });
});
