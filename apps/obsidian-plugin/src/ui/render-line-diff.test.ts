import { describe, expect, it } from "bun:test";

import {
  assembleMergedText,
  buildDiffHunks,
  type DiffHunkSegment,
  type HunkChoice,
} from "./render-line-diff";

describe("buildDiffHunks and assembleMergedText", () => {
  it("groups consecutive removed and added lines into numbered hunks with context", () => {
    const original = [
      "# Roadmap",
      "Keep polling at 15s",
      "Shared middle",
      "- [ ] Shortcuts",
      "Footer",
      "",
    ].join("\n");
    const copy = [
      "# Roadmap",
      "Switch to WebSocket push",
      "Shared middle",
      "- [x] Shortcuts (J/K)",
      "Footer",
      "",
    ].join("\n");

    const segments = buildDiffHunks(original, copy);
    const hunks = segments.filter((s): s is DiffHunkSegment => s.type === "hunk");

    expect(segments.map((s) => s.type)).toEqual(["context", "hunk", "context", "hunk", "context"]);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({
      index: 0,
      startLine: 2,
      endLine: 2,
      originalLines: ["Keep polling at 15s"],
      copyLines: ["Switch to WebSocket push"],
    });
    expect(hunks[1]).toMatchObject({
      index: 1,
      startLine: 4,
      endLine: 4,
      originalLines: ["- [ ] Shortcuts"],
      copyLines: ["- [x] Shortcuts (J/K)"],
    });

    const choices = new Map<number, HunkChoice>([
      [0, "copy"],
      [1, "both"],
    ]);
    expect(assembleMergedText(segments, choices)).toBe(
      [
        "# Roadmap",
        "Switch to WebSocket push",
        "Shared middle",
        "- [ ] Shortcuts",
        "- [x] Shortcuts (J/K)",
        "Footer",
        "",
      ].join("\n"),
    );
  });

  it("handles pure additions and pure deletions as separate hunks", () => {
    const original = "a\nb\nc\n";
    const copy = "a\nc\nd\n";

    const segments = buildDiffHunks(original, copy);
    const hunks = segments.filter((s): s is DiffHunkSegment => s.type === "hunk");
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ originalLines: ["b"], copyLines: [] });
    expect(hunks[1]).toMatchObject({ originalLines: [], copyLines: ["d"] });

    expect(
      assembleMergedText(
        segments,
        new Map([
          [0, "original"],
          [1, "copy"],
        ]),
      ),
    ).toBe("a\nb\nc\nd\n");
    expect(
      assembleMergedText(
        segments,
        new Map([
          [0, "copy"],
          [1, "original"],
        ]),
      ),
    ).toBe("a\nc\n");
  });

  it("inserts a line break for keep-both when original lacks a trailing newline", () => {
    const segments = buildDiffHunks("first\nold", "first\nnew");
    expect(assembleMergedText(segments, new Map([[0, "both"]]))).toBe("first\nold\nnew");
  });

  it("preserves CRLF line endings when combining hunks", () => {
    const segments = buildDiffHunks("top\r\norig", "top\r\ncopy");
    expect(assembleMergedText(segments, new Map([[0, "both"]]))).toBe("top\r\norig\ncopy");

    const crlfHunk = buildDiffHunks("top\r\norig\r\n", "top\r\ncopy\r\n");
    expect(assembleMergedText(crlfHunk, new Map([[0, "both"]]))).toBe("top\r\norig\r\ncopy\r\n");
  });
});
