import type { Command, PluginSettingTab } from "obsidian";
import { afterEach, expect, it, vi } from "bun:test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["unavailable", "compile"])("shows restart guidance without technical details when WebAssembly fails (%s)", async mode => {
  vi.resetModules();
  const { default: SynchPlugin } = await import("./main");
  const { createMockPlugin, getNotices, getOpenModals } = await import("./test-stubs/obsidian");
  const { t } = await import("./i18n");
  const host = createMockPlugin();
  const plugin = new SynchPlugin(host.app, host.manifest);
  const tabs: PluginSettingTab[] = [];
  const commands: Command[] = [];
  const cleanup: (() => void)[] = [];
  Object.assign(plugin, {
    addSettingTab: (tab: PluginSettingTab) => tabs.push(tab),
    addCommand: (command: Command) => commands.push(command),
    register: (callback: () => void) => cleanup.push(callback),
  });
  if (mode === "compile") plugin.app.saveLocalStorage("synch.recordSync", true);
  const load = vi.spyOn(plugin, "loadData");
  const save = vi.spyOn(plugin, "saveData");

  if (mode === "unavailable") {
    vi.stubGlobal("WebAssembly", undefined);
  } else {
    class FailingModule {
      constructor() { throw new WebAssembly.CompileError("simulated failure"); }
    }
    vi.stubGlobal("WebAssembly", Object.create(WebAssembly, { Module: { value: FailingModule } }));
  }

  await plugin.onload();
  expect(t("sync.runtimeUnavailable")).not.toMatch(/webassembly|wasm|compileerror/i);
  expect(getNotices()).toMatchObject([{ message: t("sync.runtimeUnavailable") }]);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].getSettingDefinitions()).toEqual([
    { name: t("sync.label"), desc: t("sync.runtimeUnavailable") },
    { name: t("diagnostics.header"), render: expect.any(Function) },
  ]);
  expect(commands.map(command => command.id)).toEqual(["open-sync-logs"]);
  commands[0].callback?.();
  expect(getOpenModals()).toHaveLength(1);
  getOpenModals()[0].close();
  const { writerFor } = await import("./adapters/trace/writer");
  const writer = writerFor(plugin);
  const { readStartup } = await import("./adapters/trace/startup");
  const saved = await writer.snapshot();
  expect(saved.flatMap(chunk => readStartup(chunk.bytes)?.rows.map(row => row.event.host.startup)))
    .toEqual(mode === "compile" ? ["opening", "engine-failed"] : []);
  plugin.onunload();
  for (const callback of cleanup) callback();
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
