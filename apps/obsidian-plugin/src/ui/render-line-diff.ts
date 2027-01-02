import { diffLines, type Change } from "diff";

export type HunkChoice = "original" | "copy" | "both";

export interface DiffContextSegment {
  type: "context";
  text: string;
  lines: string[];
  startLine: number;
}

export interface DiffHunkSegment {
  type: "hunk";
  index: number;
  originalText: string;
  copyText: string;
  originalLines: string[];
  copyLines: string[];
  startLine: number;
  endLine: number;
}

export type DiffSegment = DiffContextSegment | DiffHunkSegment;

function splitDiffLines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.split("\n");
  return value.endsWith("\n") ? lines.slice(0, -1) : lines;
}

/**
 * Group consecutive added and removed `diffLines` chunks into numbered hunks
 * interleaved with unchanged context segments, preserving exact substrings so
 * the assembled merge reproduces line endings and trailing newlines losslessly.
 */
export function buildDiffHunks(original: string, copy: string): DiffSegment[] {
  const changes = diffLines(original, copy);
  const segments: DiffSegment[] = [];
  let originalLine = 1;
  let hunkIndex = 0;

  let index = 0;
  while (index < changes.length) {
    const change = changes[index];
    if (!change.added && !change.removed) {
      const lines = splitDiffLines(change.value);
      segments.push({
        type: "context",
        text: change.value,
        lines,
        startLine: originalLine,
      });
      originalLine += lines.length;
      index += 1;
      continue;
    }

    let originalText = "";
    let copyText = "";
    while (index < changes.length) {
      const part = changes[index];
      if (!part.added && !part.removed) break;
      if (part.removed) originalText += part.value;
      if (part.added) copyText += part.value;
      index += 1;
    }

    const originalLines = splitDiffLines(originalText);
    const copyLines = splitDiffLines(copyText);
    const span = Math.max(originalLines.length, copyLines.length, 1);
    const startLine = originalLine;
    const endLine = startLine + span - 1;
    segments.push({
      type: "hunk",
      index: hunkIndex,
      originalText,
      copyText,
      originalLines,
      copyLines,
      startLine,
      endLine,
    });
    hunkIndex += 1;
    originalLine += originalLines.length;
  }

  return segments;
}

/**
 * Assemble merged text from `buildDiffHunks` segments and per-hunk choices.
 * Unchosen hunks fall back to `"original"` when previewing before all hunks
 * are decided.
 */
export function assembleMergedText(
  segments: readonly DiffSegment[],
  choices: ReadonlyMap<number, HunkChoice>,
): string {
  let result = "";
  for (const segment of segments) {
    if (segment.type === "context") {
      result += segment.text;
      continue;
    }

    const choice = choices.get(segment.index) ?? "original";
    if (choice === "original") {
      result += segment.originalText;
    } else if (choice === "copy") {
      result += segment.copyText;
    } else if (
      segment.originalText.length > 0 &&
      segment.copyText.length > 0 &&
      !segment.originalText.endsWith("\n")
    ) {
      const separator = segment.originalText.includes("\r\n") || segment.copyText.includes("\r\n")
        ? "\r\n"
        : "\n";
      result += `${segment.originalText}${separator}${segment.copyText}`;
    } else {
      result += segment.originalText + segment.copyText;
    }
  }
  return result;
}

export function renderLineDiff(
  contentEl: HTMLElement,
  before: string,
  after: string,
  labels: { removed: string; added: string; noChanges: string },
): void {
  const diffEl = contentEl.createDiv({
    cls: "synch-preview-content synch-preview-diff",
  });
  const legend = diffEl.createDiv({ cls: "synch-preview-diff-legend" });
  legend.createSpan({
    cls: "synch-preview-diff-legend-removed",
    text: labels.removed,
  });
  legend.createSpan({
    cls: "synch-preview-diff-legend-added",
    text: labels.added,
  });

  const changes = diffLines(before, after);
  if (!changes.some((change) => change.added || change.removed)) {
    diffEl.createEl("p", {
      cls: "synch-preview-diff-empty",
      text: labels.noChanges,
    });
    return;
  }

  const body = diffEl.createDiv({ cls: "synch-preview-diff-body" });
  for (const change of changes) {
    renderChange(body, change);
  }
}

function renderChange(container: HTMLElement, change: Change): void {
  const className = change.added
    ? "synch-preview-diff-added"
    : change.removed
      ? "synch-preview-diff-removed"
      : "synch-preview-diff-context";
  const marker = change.added ? "+" : change.removed ? "-" : " ";

  const lines = change.value.split("\n");
  const lineCount = change.value.endsWith("\n") ? lines.length - 1 : lines.length;
  for (let index = 0; index < lineCount; index += 1) {
    const row = container.createDiv({ cls: `synch-preview-diff-row ${className}` });
    row.createSpan({ cls: "synch-preview-diff-marker", text: marker });
    row.createEl("code", {
      cls: "synch-preview-diff-line",
      text: lines[index] === "" ? " " : lines[index],
    });
  }
}
