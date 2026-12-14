import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import {
  createMockPlugin, findLatestButton, getNotices, getOpenModals, getTextComponents, resetObsidianMocks, setLanguage,
} from "../../test-stubs/obsidian";
import { openConnectedSettingsTab } from "./__tests__/settings-tab-helpers";
import { DiagnosticsModal } from "./diagnostics-modal";

const report = () => getTextComponents().at(-1)!.inputEl;
const ready = () => vi.waitFor(() => expect(findLatestButton("Copy report")).toBeTruthy());

describe("diagnostics viewer", () => {
  beforeEach(resetObsidianMocks);
  afterEach(() => {
    vi.unstubAllGlobals();
    resetObsidianMocks();
  });

  it("opens an English report from localized settings without reading logs or claiming success", async () => {
    setLanguage("ko");
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const getSyncLogs = vi.fn(() => ({ count: 1, text: "private log data" }));
    openConnectedSettingsTab({ getSyncLogs });
    expect(getOpenModals()).toHaveLength(0);
    await findLatestButton("진단 실행")!.click();
    await ready();
    expect(report().readOnly).toBe(true);
    expect(report().value).toContain("Synchrun 0.0.1 · Obsidian API");
    expect(report().value).toContain("No diagnostic checks are available in this version.");
    expect(report().value).not.toMatch(/passed|failed/i);
    expect(findLatestButton("Run again")).toBeFalsy();
    expect(writeText).not.toHaveBeenCalled();
    await findLatestButton("Copy report")!.click();
    expect(writeText).toHaveBeenCalledWith(report().value);
    expect(getNotices()).toContainEqual({ message: "Report copied.", timeout: undefined });
    expect(getSyncLogs).not.toHaveBeenCalled();
    await findLatestButton("Close")!.click();
    expect(getOpenModals()).toHaveLength(0);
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
    openConnectedSettingsTab({});
    await findLatestButton(t("checks.run"))!.click();
    await ready();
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
    await vi.waitFor(() => expect(getOpenModals()).toHaveLength(0));
    expect(old.value).toBe("Running checks…");
    expect(findLatestButton("Copy report")).toBeFalsy();
  });
});
