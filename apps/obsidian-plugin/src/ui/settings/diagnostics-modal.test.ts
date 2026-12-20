import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as diagnostics from "../../app/diagnostics";
import { createTestPlugin } from "../../test-support/test-plugin";
import {
  createMockPlugin, findLatestButton, getNotices, getOpenModals, getTextComponents, resetObsidianMocks, setLanguage,
} from "../../test-stubs/obsidian";
import { openConnectedSettingsTab } from "./__tests__/settings-tab-helpers";
import { DiagnosticsModal } from "./diagnostics-modal";

const report = () => getTextComponents().at(-1)!.inputEl;
const runDiagnostics = vi.spyOn(diagnostics, "runDiagnostics");
async function ready() {
  await runDiagnostics.mock.results[0].value;
  expect(findLatestButton("Copy report")).toBeTruthy();
}

describe("diagnostics viewer", () => {
  beforeEach(resetObsidianMocks);
  afterEach(() => {
    vi.unstubAllGlobals();
    resetObsidianMocks();
  });

  it("runs the registered checks from localized settings and copies only the English report", async () => {
    setLanguage("ko");
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const getSyncLogs = vi.fn(() => ({
      count: 1,
      text: "private log data",
      records: [
        {
          timestamp: "2026-12-20T14:00:00.000Z",
          level: "info" as const,
          event: "session_started",
          details: { pluginVersion: "0.0.1" },
        },
      ],
    }));
    const { app } = createTestPlugin();
    const write = vi.spyOn(app.vault.adapter, "writeBinary");
    const tab = openConnectedSettingsTab({ getSyncLogs });
    Object.assign(tab.app, { vault: app.vault });
    expect(write).not.toHaveBeenCalled();
    expect(getOpenModals()).toHaveLength(0);
    await findLatestButton("진단 실행")!.click();
    await ready();
    expect(report().readOnly).toBe(true);
    expect(report().value).toContain("Synchrun 0.0.1 · Obsidian API");
    expect(report().value).toContain("4 passed, 0 failed");
    expect(report().value.match(/\[PASS\] File replacement/g)).toHaveLength(4);
    expect(report().value).not.toContain(".synch/");
    expect(writeText).not.toHaveBeenCalled();
    await findLatestButton("Copy report")!.click();
    expect(writeText).toHaveBeenCalledWith(report().value);
    expect(getNotices()).toContainEqual({ message: "Report copied.", timeout: undefined });
    expect(getSyncLogs).not.toHaveBeenCalled();
    await findLatestButton("Close")!.click();
    expect(getOpenModals()).toHaveLength(0);
  });

  it("reports the failing step and only known error codes without exposing private data", async () => {
    const plugin = createTestPlugin();
    vi.spyOn(plugin.app.vault.adapter, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("Disk full in /private/Vault"), { code: "ENOSPC" }))
      .mockRejectedValueOnce({ code: "/private/file", message: "local details" });
    new DiagnosticsModal(plugin.app, plugin.manifest).open();
    await ready();
    expect(report().value).toContain("2 passed, 2 failed");
    expect(report().value).toContain("[FAIL] File replacement / Install the new file");
    expect(report().value).toContain("rename · ENOSPC");
    expect(report().value).not.toMatch(/private|Vault|Disk full|local details/);
  });

  it("shows mismatches first and replaces the report on rerun", async () => {
    const plugin = createMockPlugin();
    const pass = { name: "First", expected: "Ready", actual: "Ready" };
    const run = vi.fn().mockResolvedValueOnce([pass, { ...pass, name: "Second", actual: "Busy" }])
      .mockResolvedValueOnce([pass]);
    new DiagnosticsModal(plugin.app, plugin.manifest, [{ name: "Example", run }]).open();
    await ready();
    expect(report().value).toContain("1 passed, 1 failed");
    expect(report().value).toContain("[FAIL] Example / Second\n  Expected: Ready\n  Actual:   Busy");
    expect(report().value.indexOf("[FAIL]")).toBeLessThan(report().value.indexOf("[PASS]"));
    await findLatestButton("Run again")!.click();
    expect(report().value).toContain("1 passed, 0 failed");
    expect(report().value).not.toContain("[FAIL]");
  });

  it("continues after a failed suite without exposing the exception", async () => {
    const plugin = createMockPlugin();
    new DiagnosticsModal(plugin.app, plugin.manifest, [
      { name: "Broken", run: async () => { throw new Error("/private/Vault"); } },
      { name: "Next", run: async () => [{ name: "Check", expected: "ok", actual: "ok" }] },
    ]).open();
    await ready();
    expect(report().value).toContain("[FAIL] Broken");
    expect(report().value).not.toContain("/private");
    expect(report().value).toContain("[PASS] Next / Check");
  });

  it("selects the report for manual copy if the clipboard is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    const plugin = createMockPlugin();
    new DiagnosticsModal(plugin.app, plugin.manifest, []).open();
    await ready();
    expect(report().value).toContain("No diagnostic checks are available in this version.");
    expect(report().value).not.toMatch(/passed|failed/i);
    expect(findLatestButton("Run again")).toBeFalsy();
    const select = vi.spyOn(report(), "select");
    await findLatestButton("Copy report")!.click();
    expect(select).toHaveBeenCalledOnce();
    expect(getNotices()).toContainEqual({ message: "Copy the selected report manually.", timeout: undefined });
  });

  it("ignores a pending result after closing", async () => {
    const plugin = createMockPlugin();
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const modal = new DiagnosticsModal(plugin.app, plugin.manifest, [
      { name: "Slow", run: async () => { await pending; return []; } },
    ]);
    modal.open();
    const old = report();
    modal.close();
    resume();
    await runDiagnostics.mock.results[0].value;
    expect(getOpenModals()).toHaveLength(0);
    expect(old.value).toBe("Running checks…");
    expect(findLatestButton("Copy report")).toBeFalsy();
  });
});
