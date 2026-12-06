import { describe, expect, it } from "vitest";

import { mergeText3 } from "./text-merge";
import { isAutoMergeTextPath } from "../rules/text-merge-policy";
import { initSync, wasmBase64 } from "../wasm/bindings.js";

describe("mergeText3", () => {
  it("rejects line-dense edits without retaining large line buffers in Wasm", () => {
    const { memory } = initSync({ module: Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0)) });
    const before = memory.buffer.byteLength;
    const base = "a\n".repeat(500_000);
    expect(mergeText3(base, base + "local", base + "remote")).toEqual({ status: "conflict" });
    // Allow space for the three UTF-8 inputs and allocator overhead.
    expect(memory.buffer.byteLength - before).toBeLessThan(8 * 1024 * 1024);
  });

  it("counts CRLF once and accepts exactly the cell budget", () => {
    const base = "first\r\n" + "a\r\n".repeat(998);
    const local = base + "b\r\n".repeat(1_000);
    const remote = base.replace("first", "edited");
    expect(mergeText3(base, local, remote)).toEqual({ status: "clean", text: local.replace("first", "edited") });
    expect(mergeText3(base, remote, local + "last")).toEqual({ status: "conflict" });
  });

  it("distinguishes a clean empty merge from a conflict across Wasm", () => {
    expect(mergeText3("note", "", "note")).toEqual({ status: "clean", text: "" });
  });

  it("rejects a table whose cell count would wrap a wasm32 index", () => {
    const base = "a\n".repeat(65_535);
    expect(mergeText3(base, "b\n".repeat(65_535), "c")).toEqual({ status: "conflict" });
  });

  it("merges independent line edits", () => {
    expect(
      mergeText3(
        "Title\n\noriginal line\n",
        "Title\n\nlocal line\n",
        "Remote title\n\noriginal line\n",
      ),
    ).toEqual({
      status: "clean",
      text: "Remote title\n\nlocal line\n",
    });
  });

  it.each([
    { base: "", local: "\uFEFF", remote: "", expected: "\uFEFF" },
    { base: "", local: "", remote: "\uFEFF", expected: "\uFEFF" },
    { base: "\uFEFF", local: "", remote: "\uFEFF", expected: "" },
    { base: "\uFEFF", local: "\uFEFF", remote: "", expected: "" },
  ])("merges a unilateral BOM change separately from first-line edits %#", (bom) => {
    expect(mergeText3(bom.base + "one\n", bom.local + "intro\none\n", bom.remote + "ONE\n"))
      .toEqual({ status: "clean", text: bom.expected + "intro\nONE\n" });
  });

  it("consumes the base line first when two alignments are equally long", () => {
    expect(mergeText3("a\nb\n", "b\na\n", "b\n")).toEqual({
      status: "clean",
      text: "b\na\n",
    });
  });

  it("applies a shared insertion once alongside independent edits", () => {
    expect(mergeText3("a\nb\n", "new\na\nB\n", "new\na\nb\n"))
      .toEqual({ status: "clean", text: "new\na\nB\n" });
  });

  it("reports overlapping edits as conflicts", () => {
    expect(mergeText3("one\n", "local\n", "remote\n")).toEqual({
      status: "conflict",
    });
  });

  it("does not attempt automatic merge when the LCS budget would exceed 2M cells", () => {
    const base = numberedLines(2_000);
    const local = `${base}local\n`;
    const remote = `remote\n${base}`;

    expect(mergeText3(base, local, remote)).toEqual({
      status: "conflict",
    });
  });

  it("keeps exact-match fast paths for line-dense inputs", () => {
    const text = numberedLines(10_001);

    expect(mergeText3("base\n", text, text)).toEqual({
      status: "clean",
      text,
    });
  });
});

describe("isAutoMergeTextPath", () => {
  it("allows mergeable text extensions case-insensitively", () => {
    expect(isAutoMergeTextPath("Folder/note.md")).toBe(true);
    expect(isAutoMergeTextPath("Folder/note.MD")).toBe(true);
  });

  it("rejects unsupported or extensionless paths", () => {
    expect(isAutoMergeTextPath("Folder/image.png")).toBe(false);
    expect(isAutoMergeTextPath("Folder/.md")).toBe(false);
    expect(isAutoMergeTextPath("Folder/README")).toBe(false);
  });
});

function numberedLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index}\n`).join("");
}
