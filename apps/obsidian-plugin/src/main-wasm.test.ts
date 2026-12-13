import type { PluginSettingTab } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["unavailable", "compile"])("shows restart guidance without technical details when WebAssembly fails (%s)", async mode => {
  vi.resetModules();
  const { default: SynchPlugin } = await import("./main");
  const { createMockPlugin, getNotices } = await import("./test-stubs/obsidian");
  const { t } = await import("./i18n");
  const host = createMockPlugin();
  const plugin = new SynchPlugin(host.app, host.manifest);
  const tabs: PluginSettingTab[] = [];
  Object.assign(plugin, { addSettingTab: (tab: PluginSettingTab) => tabs.push(tab) });
  const load = vi.spyOn(plugin, "loadData");
  const save = vi.spyOn(plugin, "saveData");

  if (mode === "unavailable") {
    vi.stubGlobal("WebAssembly", undefined);
  } else {
    vi.spyOn(WebAssembly, "Module").mockImplementation(function () {
      throw new WebAssembly.CompileError("simulated failure");
    });
  }

  await plugin.onload();
  expect(t("sync.runtimeUnavailable")).not.toMatch(/webassembly|wasm|compileerror/i);
  expect(getNotices()).toMatchObject([{ message: t("sync.runtimeUnavailable") }]);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].getSettingDefinitions()).toEqual([
    { name: t("sync.label"), desc: t("sync.runtimeUnavailable") },
  ]);
  plugin.onunload();
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
