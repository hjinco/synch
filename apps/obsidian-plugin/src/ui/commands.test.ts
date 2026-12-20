import type { Command, Plugin } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../i18n";
import { resetObsidianMocks } from "../test-stubs/obsidian";
import { registerSynchCommands, type SynchCommandController } from "./commands";

function createController(): SynchCommandController {
  return {
    showAuthStatus: vi.fn(async () => {}),
    showRemoteVaultStatus: vi.fn(async () => {}),
    beginDeviceLogin: vi.fn(async () => {}),
    signOutDevice: vi.fn(async () => {}),
    createRemoteVaultFromPrompt: vi.fn(async () => {}),
    connectRemoteVaultFromPrompt: vi.fn(async () => {}),
    disconnectRemoteVault: vi.fn(async () => {}),
    openVersionHistoryPane: vi.fn(async () => {}),
    openConflictPane: vi.fn(async () => {}),
    openSyncLogs: vi.fn(() => {}),
    openPluginDiagnostics: vi.fn(() => {}),
    syncNow: vi.fn(async () => {}),
  };
}

describe("registerSynchCommands", () => {
  beforeEach(resetObsidianMocks);

  it("registers open-sync-logs and run-plugin-diagnostics commands before sign-in", () => {
    const commands: Command[] = [];
    const plugin = {
      addCommand: (command: Command) => {
        commands.push(command);
        return command;
      },
    } as unknown as Plugin;
    const controller = createController();

    registerSynchCommands(plugin, controller);

    const openLogs = commands.find((command) => command.id === "open-sync-logs");
    const runDiagnostics = commands.find((command) => command.id === "run-plugin-diagnostics");

    expect(openLogs?.name).toBe(t("diagnostics.openCommand"));
    expect(runDiagnostics?.name).toBe(t("checks.runCommand"));

    openLogs?.callback?.();
    runDiagnostics?.callback?.();

    expect(controller.openSyncLogs).toHaveBeenCalledTimes(1);
    expect(controller.openPluginDiagnostics).toHaveBeenCalledTimes(1);
  });
});
