/** @jest-environment jsdom */
import { Platform } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";

import { t } from "../../i18n";
import {
  App,
  findLatestButton,
  getNotices,
  resetObsidianMocks,
  setLanguage,
} from "../../test-stubs/obsidian";
import type { SynchSyncLogs, SyncLogRow, TraceExport } from "../contracts";
import { downloadTrace } from "./sync-logs-helpers";
import { SyncLogsModal } from "./sync-logs-modal";

const session = "f196ef1368c7a30d178dbedc570f1180";
const reply: SyncLogRow = {
  position: "#49", event: "push.response", context: "F19 S40 unobserved",
  details: { session, event: { host: { evidence: {
    file: 19, submission: 40, cause: 46, detail: { push: { response: "unobserved" } },
  } } } },
};
const failure: SyncLogRow = {
  position: "#53", event: "failed", context: "push connection",
  details: { session, event: { failed: { kind: "connection", action: { retry: { surface: false } } } } },
};

function trace(overrides: Partial<TraceExport> = {}): TraceExport {
  return {
    bytes: Uint8Array.of(0, 43, 45, 204), sessions: 2, gaps: 0,
    startupOnly: false, memoryOnly: false, current: () => true, mayShare: async () => true,
    ...overrides,
  };
}

function openViewer(prepareExport = async () => trace()) {
  let snapshot: SynchSyncLogs = { records: [reply, failure], generation: 1 };
  let notify!: () => void;
  const unsubscribe = vi.fn();
  const loadHistory = vi.fn(async () => {});
  const getSnapshot = vi.fn(() => snapshot);
  const clear = vi.fn(async () => { snapshot = { records: [], generation: 2 }; });
  const modal = new SyncLogsModal(new App() as never, {
    recording: false, loadHistory, getSnapshot, prepareExport, clear,
    subscribe: listener => { notify = listener; return unsubscribe; },
  }, () => {});
  const content = document.createElement("div");
  document.body.appendChild(content);
  Object.assign(modal, { contentEl: content });
  modal.open();
  const input = content.querySelector("input")!;
  return {
    modal, content, input, unsubscribe, clear,
    search(value: string) {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    },
    refresh(records: SyncLogRow[], generation = 1) {
      snapshot = { records, generation };
      const reads = getSnapshot.mock.calls.length;
      for (let i = 0; i < 10; i++) notify();
      vi.advanceTimersByTime(50);
      expect(getSnapshot).toHaveBeenCalledTimes(reads + 1);
      expect(loadHistory).toHaveBeenCalledOnce();
    },
  };
}

describe("SyncLogsModal", () => {
  beforeEach(resetObsidianMocks);
  afterEach(() => {
    vi.unstubAllGlobals();
    resetObsidianMocks();
    document.body.innerHTML = "";
  });

  it("shows compact English events and searches the collapsed details in a localized UI", () => {
    setLanguage("ko-KR");
    const { modal, content, input, search } = openViewer();
    expect(input.getAttribute("aria-label")).toBe("로그 검색");
    expect(content.querySelector("pre")).toBeNull();
    expect(content.textContent).not.toContain(session);
    expect([...content.querySelector("summary")!.children].map(el => el.textContent))
      .toEqual(["#49", "push.response", "F19 S40 unobserved"]);
    search("  f19  ");
    expect(content.querySelectorAll("details")).toHaveLength(1);
    const row = content.querySelector("details")!;
    row.open = true;
    row.dispatchEvent(new window.Event("toggle"));
    expect(JSON.parse(row.querySelector("pre")!.textContent!)).toEqual(reply.details);
    search("retry");
    expect(content.querySelectorAll("details")).toHaveLength(1);
    expect(content.textContent).toContain("#53");
    search("F1");
    expect(content.textContent).toContain(t("diagnostics.noMatches"));
    search("");
    expect(content.querySelectorAll("details")).toHaveLength(2);
    modal.close();
  });

  it("keeps expanded rows and the reading position as live events arrive and expire", () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { modal, content, refresh, unsubscribe } = openViewer();
    const list = content.querySelector<HTMLElement>(".synch-logs-list")!;
    Object.defineProperty(list, "scrollHeight", { value: 600 });
    Object.defineProperty(list, "clientHeight", { value: 200 });
    list.scrollTop = 100;
    const retained = list.querySelectorAll("details")[1];
    retained.open = true;
    refresh([failure, { ...reply, position: "#54" }]);
    expect(list.firstElementChild).toBe(retained);
    expect(retained.open).toBe(true);
    expect(list.lastElementChild?.textContent).toContain("#54");
    expect(list.scrollTop).toBe(100);
    refresh([], 2);
    expect(list.childElementCount).toBe(0);
    expect(content.textContent).toContain(t("diagnostics.empty"));
    modal.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("requires confirmation before deleting and removes the preview with the rows", async () => {
    const { modal, content, clear } = openViewer();
    await findLatestButton(t("diagnostics.export"))!.click();
    await findLatestButton(t("diagnostics.clear"))!.click();
    expect(clear).not.toHaveBeenCalled();
    await findLatestButton(t("diagnostics.confirmClear"))!.click();
    expect(clear).toHaveBeenCalledOnce();
    expect(content.textContent).toContain(t("diagnostics.empty"));
    expect(content.textContent).not.toContain(t("diagnostics.privacy"));
    modal.close();
  });

  it("shares only the selected binary file using the native mobile share sheet", async () => {
    const share = vi.fn(async (_data: ShareData) => {});
    vi.stubGlobal("navigator", { share, canShare: () => true });
    const wasMobile = Platform.isMobile;
    Platform.isMobile = true;
    try {
      const bytes = new Uint8Array([1, 2, 3, 4]);
      expect(await downloadTrace(bytes.subarray(1, 3), document)).toBe(true);
      const file = share.mock.calls[0][0].files![0];
      expect(file.name).toEndWith(".synctrace");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes.slice(1, 3));
    } finally {
      Platform.isMobile = wasMobile;
    }
  });

  it("labels memory-only exports, retries history and blocks stale saves", async () => {
    const save = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: save });
    let memoryOnly = true;
    const mayShare = vi.fn(async () => false);
    const { modal, content } = openViewer(async () => trace({ memoryOnly, mayShare }));
    await findLatestButton(t("diagnostics.export"))!.click();
    expect(content.textContent).toContain(t("diagnostics.memoryOnly"));
    expect(content.textContent).not.toContain(t("diagnostics.scope", { sessions: 2 }));
    memoryOnly = false;
    await findLatestButton(t("diagnostics.retryHistory"))!.click();
    expect(content.querySelector(".synch-logs-preview")?.textContent).toBe("All sessions (2) · 4 B · No paths or file contents");
    await findLatestButton(t("diagnostics.save"))!.click();
    expect(mayShare).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(getNotices().at(-1)?.message).toBe(t("diagnostics.exportFailed"));
    modal.close();
  });

  it("invalidates a pending save and clears the search when another window clears logs", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const save = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: save });
    const permission = Promise.withResolvers<boolean>();
    const { modal, content, input, search, refresh } = openViewer(async () => trace({ mayShare: () => permission.promise }));
    search("unobserved");
    await findLatestButton(t("diagnostics.export"))!.click();
    const pending = findLatestButton(t("diagnostics.save"))!.click();
    refresh([failure], 2);
    permission.resolve(true);
    await pending;
    expect(save).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(content.textContent).not.toContain(t("diagnostics.privacy"));
    expect(content.textContent).toContain("#53");
    modal.close();
  });

  it("previews and saves the entire trace even when no rows match the search", async () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:synch-test");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const file = trace({ gaps: 1 });
    const prepare = vi.fn(async () => file);
    const { modal, content, search } = openViewer(prepare);
    search("no-match");
    await findLatestButton(t("diagnostics.export"))!.click();
    expect(prepare).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(content.textContent).toContain(t("diagnostics.scope", { sessions: 2 }));
    expect(content.textContent).toContain(t("diagnostics.gaps", { count: 1 }));
    expect(content.textContent).toContain(t("diagnostics.privacy"));
    await findLatestButton(t("diagnostics.save"))!.click();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:synch-test");
    expect(new Uint8Array(await createObjectURL.mock.calls[0][0].arrayBuffer())).toEqual(file.bytes.slice());
    modal.close();
  });
});
