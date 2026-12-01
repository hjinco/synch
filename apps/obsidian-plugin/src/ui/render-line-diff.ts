import { diffLines, type Change } from "diff";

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
