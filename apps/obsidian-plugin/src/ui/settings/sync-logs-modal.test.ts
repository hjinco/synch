/** @jest-environment jsdom */
import type { SyncDiagnosticRecord } from "@synch/sync-runtime/diagnostics";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";

import { t } from "../../i18n";
import {
  App,
  findLatestButton,
  getNotices,
  getOpenModals,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import type { SynchSyncLogs } from "../contracts";
import {
  buildExportText,
  countBufferedRecords,
  filterSyncLogRecords,
  formatLogTimestamp,
  formatRecordDetailsSummary,
} from "./sync-logs-helpers";
import { SyncLogsModal } from "./sync-logs-modal";

function makeRecord(overrides: Partial<SyncDiagnosticRecord> = {}): SyncDiagnosticRecord {
  return {
    timestamp: "2026-12-20T14:22:08.000Z",
    level: "info",
    event: "file_sync_completed",
    details: { direction: "upload", operation: "upsert", path: "Notes/Daily.md" },
    ...overrides,
  };
}

function mountRealDomModal(modal: SyncLogsModal): { modalEl: HTMLDivElement; contentEl: HTMLDivElement } {
  const modalEl = document.createElement("div");
  const contentEl = document.createElement("div");
  modalEl.appendChild(contentEl);
  document.body.appendChild(modalEl);
  Object.assign(modal, { modalEl, contentEl });
  return { modalEl, contentEl };
}

describe("sync-logs-helpers", () => {
  it("filters 1,000 records by filename and severity quickly", () => {
    const records: SyncDiagnosticRecord[] = [];
    for (let i = 0; i < 1_000; i += 1) {
      const isError = i % 25 === 0;
      const isWarn = !isError && i % 10 === 0;
      records.push({
        timestamp: `2026-12-20T14:00:${String(i % 60).padStart(2, "0")}.000Z`,
        level: isError ? "error" : isWarn ? "warn" : "info",
        event: isError ? "file_sync_failed" : isWarn ? "retry_scheduled" : "file_sync_completed",
        details: isError
          ? { path: `Projects/Q4 Roadmap-${i}.md`, reason: "offline" }
          : isWarn
            ? { attempt: 2, delayMs: 5000 }
            : { path: `Notes/Note-${i}.md` },
      });
    }

    const start = performance.now();
    const errorRoadmap = filterSyncLogRecords(records, "errors", "Roadmap-25");
    const elapsedMs = performance.now() - start;

    expect(errorRoadmap).toHaveLength(2); // 25 and 250
    expect(elapsedMs).toBeLessThan(200);
    expect(filterSyncLogRecords(records, "warnings", "")).toHaveLength(80);
    expect(filterSyncLogRecords(records, "files", "")).toHaveLength(920);
  });

  it("formats timestamps, details summary, buffered count, and export text", () => {
    expect(formatLogTimestamp("2026-12-20T14:22:08.123Z")).toBe("14:22:08");

    const record = makeRecord({
      level: "error",
      event: "file_sync_failed",
      details: { direction: "upload", path: "Projects/Q4 Roadmap.md", reason: "offline" },
    });
    expect(formatRecordDetailsSummary(record)).toEqual({
      path: "Projects/Q4 Roadmap.md",
      detailsText: "direction=upload · reason=offline",
    });

    const r1 = makeRecord({ timestamp: "2026-12-20T14:00:01.000Z" });
    const r2 = makeRecord({ timestamp: "2026-12-20T14:00:02.000Z" });
    const r3 = makeRecord({ timestamp: "2026-12-20T14:00:03.000Z" });
    expect(countBufferedRecords([r1], [r1, r2, r3])).toBe(2);

    const snapshot: SynchSyncLogs = {
      count: 2,
      text: "Synch sync diagnostics (v0.8.2)\nfull-line-1\nfull-line-2",
      records: [r1, record],
    };
    expect(buildExportText(snapshot, [r1, record], false)).toBe(snapshot.text);
    const filteredText = buildExportText(snapshot, [record], true);
    expect(filteredText).toContain("Synch sync diagnostics (v0.8.2)");
    expect(filteredText).toContain("Filtered: 1 of 2");
    expect(filteredText).toContain("file_sync_failed");
    expect(filteredText).toContain("Projects/Q4 Roadmap.md");
  });
});

describe("SyncLogsModal", () => {
  beforeEach(() => {
    resetObsidianMocks();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetObsidianMocks();
    document.body.innerHTML = "";
  });

  it("filters rows by search query and severity/files buttons and renders paths safely as text", () => {
    const records: SyncDiagnosticRecord[] = [
      makeRecord({
        timestamp: "2026-12-20T14:21:35.000Z",
        level: "info",
        event: "session_started",
        details: { pluginVersion: "0.8.2" },
      }),
      makeRecord({
        timestamp: "2026-12-20T14:21:40.000Z",
        level: "warn",
        event: "retry_scheduled",
        details: { attempt: 2, delayMs: 5000 },
      }),
      makeRecord({
        timestamp: "2026-12-20T14:22:08.000Z",
        level: "error",
        event: "file_sync_failed",
        details: {
          direction: "upload",
          path: "Projects/<script>alert(1)</script>Roadmap.md",
          reason: "offline",
        },
      }),
    ];

    const modal = new SyncLogsModal(new App() as never, {
      getSyncLogs: () => ({ count: records.length, text: "Synch sync diagnostics", records }),
      clearSyncLogs: () => {},
      subscribeSyncLogs: () => () => {},
    });
    const { contentEl } = mountRealDomModal(modal);
    modal.open();

    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(3);
    expect(contentEl.querySelector(".synch-logs-count")?.textContent).toBe("3 events");
    // Ensure raw HTML in path is never injected as a DOM element.
    expect(contentEl.querySelector("script")).toBeNull();
    expect(contentEl.querySelector(".synch-log-path")?.textContent).toBe(
      "Projects/<script>alert(1)</script>Roadmap.md",
    );

    // Search narrows rows and updates visible match count.
    const searchInput = contentEl.querySelector<HTMLInputElement>(".synch-logs-search-input")!;
    const clearSearch = contentEl.querySelector<HTMLButtonElement>(".synch-logs-search-clear")!;
    expect(clearSearch.classList.contains("is-hidden")).toBe(true);
    searchInput.value = "Roadmap";
    searchInput.dispatchEvent(new window.Event("input"));
    expect(clearSearch.classList.contains("is-hidden")).toBe(false);
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(1);
    expect(contentEl.querySelector(".synch-logs-count")?.textContent).toBe("1 matching of 3");

    // Combining with Warnings filter yields 0 matches and shows empty-filter message.
    const filterButtons = Array.from(contentEl.querySelectorAll<HTMLButtonElement>(".synch-logs-filter-btn"));
    const warningsBtn = filterButtons.find((btn) => btn.textContent === t("diagnostics.filterWarnings"))!;
    const errorsBtn = filterButtons.find((btn) => btn.textContent === t("diagnostics.filterErrors"))!;
    const filesBtn = filterButtons.find((btn) => btn.textContent === t("diagnostics.filterFiles"))!;

    expect(warningsBtn.getAttribute("aria-pressed")).toBe("false");
    warningsBtn.click();
    expect(warningsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(0);
    expect(contentEl.querySelector(".synch-logs-no-matches")?.textContent).toBe(t("diagnostics.noMatches"));

    // Clear search and verify Warnings filter shows only warning row.
    clearSearch.click();
    expect(document.activeElement).toBe(searchInput);
    expect(clearSearch.classList.contains("is-hidden")).toBe(true);
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(1);
    expect(contentEl.querySelector(".synch-log-badge")?.textContent).toBe("WARN");

    // Errors filter shows only error row.
    errorsBtn.click();
    expect(warningsBtn.getAttribute("aria-pressed")).toBe("false");
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(1);
    expect(contentEl.querySelector(".synch-log-badge")?.textContent).toBe("ERROR");

    // Files filter shows only file-related record.
    filesBtn.click();
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(1);
    expect(contentEl.querySelector(".synch-log-event")?.textContent).toBe("file_sync_failed");

    modal.close();
  });

  it("auto-pauses on scroll up, buffers incoming 50ms updates without jumping scroll, and resumes on Jump to latest", () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });

    const listeners = new Set<() => void>();
    const flushUpdates = () => {
      for (const listener of listeners) listener();
      vi.advanceTimersByTime(50);
    };
    const records: SyncDiagnosticRecord[] = [
      makeRecord({ timestamp: "2026-12-20T14:21:00.000Z", event: "session_started", details: { pluginVersion: "0.8.2" } }),
      makeRecord({ timestamp: "2026-12-20T14:21:10.000Z", event: "file_sync_completed", details: { path: "A.md" } }),
    ];

    const modal = new SyncLogsModal(new App() as never, {
      getSyncLogs: () => ({ count: records.length, text: "Synch sync diagnostics", records: records.slice() }),
      clearSyncLogs: () => {},
      subscribeSyncLogs: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    });
    const { contentEl } = mountRealDomModal(modal);
    modal.open();

    const listEl = contentEl.querySelector<HTMLElement>(".synch-logs-list")!;
    Object.defineProperty(listEl, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(listEl, "clientHeight", { value: 200, configurable: true });

    // User scrolls away from bottom.
    listEl.scrollTop = 100;
    listEl.dispatchEvent(new window.Event("scroll"));

    const bannerEl = contentEl.querySelector<HTMLElement>(".synch-logs-paused-banner")!;
    expect(bannerEl.classList.contains("is-hidden")).toBe(false);
    expect(contentEl.querySelector(".synch-logs-pause-label")?.textContent).toBe(t("diagnostics.resume"));

    // Two new records arrive; scrollTop must not jump and banner must show buffered count.
    records.push(
      makeRecord({ timestamp: "2026-12-20T14:22:01.000Z", event: "file_sync_completed", details: { path: "B.md" } }),
      makeRecord({ timestamp: "2026-12-20T14:22:02.000Z", event: "file_sync_failed", level: "error", details: { path: "C.md", reason: "offline" } }),
    );
    flushUpdates();

    expect(listEl.scrollTop).toBe(100);
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(2);
    expect(bannerEl.textContent).toContain("2 new events buffered");

    // Clicking Jump to latest applies buffered updates and scrolls to bottom.
    contentEl.querySelector<HTMLButtonElement>(".synch-logs-jump-btn")!.click();
    expect(bannerEl.classList.contains("is-hidden")).toBe(true);
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(4);
    expect(listEl.scrollTop).toBe(400);

    const retained = listEl.children[1];
    records.shift();
    records.push(makeRecord({ event: "file_sync_completed", details: { path: "D.md" } }));
    flushUpdates();
    expect(listEl.children).toHaveLength(4);
    expect(listEl.firstElementChild).toBe(retained);
    expect(listEl.lastElementChild?.textContent).toContain("D.md");

    // Clearing a paused log must reset pause before new rows arrive.
    contentEl.querySelector<HTMLButtonElement>(".synch-logs-pause-btn")!.click();
    records.length = 0;
    flushUpdates();
    expect(contentEl.querySelector(".synch-diagnostics-empty")?.textContent).toBe(t("diagnostics.empty"));
    records.push(makeRecord());
    flushUpdates();
    expect(contentEl.querySelectorAll(".synch-log-row")).toHaveLength(1);
    expect(contentEl.querySelector(".synch-logs-pause-btn")?.getAttribute("aria-pressed")).toBe("false");

    modal.close();
  });

  it("exports filtered or full logs as plain text and copies formatted diagnostic text", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const createdBlobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return "blob:synch-test";
    });
    const revokeObjectURL = vi.fn(() => {});
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    const records: SyncDiagnosticRecord[] = [
      makeRecord({ level: "info", event: "session_started", details: { pluginVersion: "0.8.2" } }),
      makeRecord({ level: "error", event: "file_sync_failed", details: { path: "Notes/Broken.md", reason: "offline" } }),
    ];
    const fullText = "Synch sync diagnostics (v0.8.2)\nline-1\nline-2";

    const modal = new SyncLogsModal(new App() as never, {
      getSyncLogs: () => ({ count: records.length, text: fullText, records }),
      clearSyncLogs: () => {},
      subscribeSyncLogs: () => () => {},
    });
    const { contentEl } = mountRealDomModal(modal);
    modal.open();

    // Filter to Errors, then click Export -> should export filtered log.
    const errorsBtn = Array.from(contentEl.querySelectorAll<HTMLButtonElement>(".synch-logs-filter-btn"))
      .find((btn) => btn.textContent === t("diagnostics.filterErrors"))!;
    errorsBtn.click();

    await findLatestButton(t("diagnostics.export"))?.click();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:synch-test");
    const exportedText = await createdBlobs[0]!.text();
    expect(exportedText).toContain("Filtered: 1 of 2");
    expect(exportedText).toContain("Notes/Broken.md");
    expect(exportedText).not.toContain("session_started");
    expect(getNotices()).toContainEqual({ message: t("diagnostics.exported"), timeout: undefined });

    // Click Copy logs -> copies formatted diagnostic text.
    await findLatestButton(t("diagnostics.copy"))?.click();
    expect(writeText).toHaveBeenCalledWith(fullText);
    vi.stubGlobal("navigator", {});
    await findLatestButton(t("diagnostics.copy"))?.click();
    expect(getNotices().at(-1)?.message).toBe(t("diagnostics.copyFailed"));

    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("close"))?.click();
    expect(getOpenModals()).toHaveLength(0);
  });
});
