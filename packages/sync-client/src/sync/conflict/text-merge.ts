export type TextMergeResult =
  | {
      status: "clean";
      text: string;
    }
  | {
      status: "conflict";
    };

type Replacement = {
  start: number;
  end: number;
  lines: string[];
};

const BOM = "\uFEFF";
const MAX_LCS_CELLS = 2_000_000;

export function mergeText3(base: string, local: string, remote: string): TextMergeResult {
  // Inserting a new first line moves the BOM to that line. Merge the encoding
  // marker separately so the insertion does not also replace the old first line.
  const baseHasBom = base.startsWith(BOM);
  const localHasBom = local.startsWith(BOM);
  const remoteHasBom = remote.startsWith(BOM);
  const hasBom = localHasBom === baseHasBom ? remoteHasBom : localHasBom;
  const merged = mergeBody(
    baseHasBom ? base.slice(1) : base,
    localHasBom ? local.slice(1) : local,
    remoteHasBom ? remote.slice(1) : remote,
  );
  return merged.status === "clean" && hasBom
    ? { status: "clean", text: BOM + merged.text }
    : merged;
}

function mergeBody(base: string, local: string, remote: string): TextMergeResult {
  if (local === remote || base === remote) {
    return { status: "clean", text: local };
  }
  if (base === local) {
    return { status: "clean", text: remote };
  }

  const baseLines = splitLines(base);
  const localLines = splitLines(local);
  const remoteLines = splitLines(remote);
  if (
    exceedsLcsBudget(baseLines, localLines) ||
    exceedsLcsBudget(baseLines, remoteLines)
  ) {
    return { status: "conflict" };
  }

  const localChanges = diffReplacements(baseLines, localLines);
  const remoteChanges = diffReplacements(baseLines, remoteLines);
  const merged = mergeReplacements(baseLines, localChanges, remoteChanges);
  return merged ? { status: "clean", text: merged.join("") } : { status: "conflict" };
}

function splitLines(text: string): string[] {
  const lines = text.match(/[^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/g) ?? [];
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function exceedsLcsBudget(left: string[], right: string[]): boolean {
  return (left.length + 1) * (right.length + 1) > MAX_LCS_CELLS;
}

function diffReplacements(base: string[], variant: string[]): Replacement[] {
  const lcs = createLcsTable(base, variant);
  const replacements: Replacement[] = [];
  let baseStart = 0;
  let variantStart = 0;

  // Each gap between matching lines is one replacement.
  function appendGap(baseEnd: number, variantEnd: number) {
    if (baseStart !== baseEnd || variantStart !== variantEnd) {
      replacements.push({
        start: baseStart,
        end: baseEnd,
        lines: variant.slice(variantStart, variantEnd),
      });
    }
  }

  let baseIndex = 0;
  let variantIndex = 0;
  while (baseIndex < base.length && variantIndex < variant.length) {
    if (base[baseIndex] === variant[variantIndex]) {
      appendGap(baseIndex, variantIndex);
      baseIndex += 1;
      variantIndex += 1;
      baseStart = baseIndex;
      variantStart = variantIndex;
    } else if (lcs[baseIndex + 1][variantIndex] >= lcs[baseIndex][variantIndex + 1]) {
      // Consume the base line first on ties to preserve repeated-line alignment.
      baseIndex += 1;
    } else {
      variantIndex += 1;
    }
  }
  appendGap(base.length, variant.length);
  return replacements;
}

function createLcsTable(left: string[], right: string[]): number[][] {
  const table = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );

  for (let leftIndex = left.length - 1; leftIndex >= 0; leftIndex -= 1) {
    for (let rightIndex = right.length - 1; rightIndex >= 0; rightIndex -= 1) {
      table[leftIndex][rightIndex] =
        left[leftIndex] === right[rightIndex]
          ? table[leftIndex + 1][rightIndex + 1] + 1
          : Math.max(table[leftIndex + 1][rightIndex], table[leftIndex][rightIndex + 1]);
    }
  }

  return table;
}

function mergeReplacements(
  base: string[],
  localChanges: Replacement[],
  remoteChanges: Replacement[],
): string[] | null {
  const output: string[] = [];
  let baseIndex = 0;
  let localIndex = 0;
  let remoteIndex = 0;

  const copyUnchanged = (targetIndex: number) => {
    while (baseIndex < targetIndex) {
      output.push(base[baseIndex]);
      baseIndex += 1;
    }
  };

  while (localIndex < localChanges.length || remoteIndex < remoteChanges.length) {
    const local = localChanges[localIndex];
    const remote = remoteChanges[remoteIndex];
    let next: Replacement;

    // Check identical ranges first, including two insertions at the same point.
    if (local && remote && local.start === remote.start && local.end === remote.end) {
      if (!sameLines(local.lines, remote.lines)) return null;
      next = local;
      localIndex += 1;
      remoteIndex += 1;
    } else if (!remote || (local && local.end <= remote.start)) {
      next = local;
      localIndex += 1;
    } else if (!local || remote.end <= local.start) {
      next = remote;
      remoteIndex += 1;
    } else {
      return null;
    }

    copyUnchanged(next.start);
    output.push(...next.lines);
    baseIndex = next.end;
  }

  copyUnchanged(base.length);
  return output;
}

function sameLines(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}
