import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { Command } from "obsidian";

import { t } from "../i18n";
import { createMockPlugin, getNotices, resetObsidianMocks } from "../test-stubs/obsidian";
import { registerSynchCommands, type SynchCommandController } from "./commands";

function createCommandController(
  overrides: Partial<SynchCommandController> = {},
): SynchCommandController {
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
    openSyncLogs: vi.fn(),
    openDeletedFiles: vi.fn(),
    isSyncEnabled: () => true,
    setSyncEnabled: vi.fn(async () => {}),
    syncNow: vi.fn(async () => {}),
    ...overrides,
  };
}

function registerCommands(overrides: Partial<SynchCommandController> = {}) {
  const plugin = createMockPlugin();
  const commands = new Map<string, Command>();
  Object.assign(plugin, {
    addCommand: (command: Command) => {
      commands.set(command.id, command);
      return command;
    },
  });
  const controller = createCommandController(overrides);
  registerSynchCommands(plugin, controller);
  return { commands, controller };
}

describe("registerSynchCommands", () => {
  beforeEach(resetObsidianMocks);

  it("registers stop-sync, start-sync, open-sync-logs, and open-deleted-files commands", () => {
    const { commands } = registerCommands();

    expect(commands.get("stop-sync")?.name).toBe(t("sync.stop"));
    expect(commands.get("start-sync")?.name).toBe(t("sync.start"));
    expect(commands.get("open-sync-logs")?.name).toBe(t("diagnostics.open"));
    expect(commands.get("open-deleted-files")?.name).toBe(t("deleted.header"));
  });

  it("toggles sync pause and resume via checkCallback based on current state", async () => {
    let enabled = true;
    const setSyncEnabled = vi.fn(async (next: boolean) => {
      enabled = next;
    });
    const { commands } = registerCommands({
      isSyncEnabled: () => enabled,
      setSyncEnabled,
    });

    const stopSync = commands.get("stop-sync")!;
    const startSync = commands.get("start-sync")!;

    expect(stopSync.checkCallback?.(true)).toBe(true);
    expect(startSync.checkCallback?.(true)).toBe(false);
    expect(setSyncEnabled).not.toHaveBeenCalled();

    expect(stopSync.checkCallback?.(false)).toBe(true);
    await Promise.resolve();
    expect(setSyncEnabled).toHaveBeenCalledWith(false);

    expect(stopSync.checkCallback?.(true)).toBe(false);
    expect(startSync.checkCallback?.(true)).toBe(true);

    expect(startSync.checkCallback?.(false)).toBe(true);
    await Promise.resolve();
    expect(setSyncEnabled).toHaveBeenLastCalledWith(true);
  });

  it("shows a notice if pausing or resuming sync fails from a command", async () => {
    let enabled = true;
    const { commands } = registerCommands({
      isSyncEnabled: () => enabled,
      setSyncEnabled: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });

    commands.get("stop-sync")!.checkCallback?.(false);
    await Promise.resolve();
    expect(getNotices().map((notice) => notice.message)).toContain(t("sync.pauseSaveFailed"));

    enabled = false;
    commands.get("start-sync")!.checkCallback?.(false);
    await Promise.resolve();
    expect(getNotices().map((notice) => notice.message)).toContain(t("error.autoSyncResume"));
  });

  it("opens sync logs and deleted files modals from commands", () => {
    const { commands, controller } = registerCommands();

    commands.get("open-sync-logs")!.callback?.();
    commands.get("open-deleted-files")!.callback?.();

    expect(controller.openSyncLogs).toHaveBeenCalledTimes(1);
    expect(controller.openDeletedFiles).toHaveBeenCalledTimes(1);
  });
});
