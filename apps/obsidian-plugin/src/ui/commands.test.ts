import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { Command } from "obsidian";

import { setSynchLanguagePreference, t } from "../i18n";
import {
  createMockPlugin,
  findLatestButton,
  getCreatedElementTexts,
  getNotices,
  getOpenModals,
  resetObsidianMocks,
} from "../test-stubs/obsidian";
import {
  registerSynchAccountCommands,
  registerSynchCommands,
  type SynchCommandController,
} from "./commands";

function createCommandController(
  overrides: Partial<SynchCommandController> = {},
): SynchCommandController {
  return {
    showAuthStatus: vi.fn(async () => {}),
    showRemoteVaultStatus: vi.fn(async () => {}),
    isChangingApiServer: () => false,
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
  registerSynchAccountCommands(plugin, controller);
  return { commands, controller };
}

describe("registerSynchAccountCommands", () => {
  beforeEach(resetObsidianMocks);

  it("disables sign-in commands until the server save finishes", () => {
    let saving = true;
    const { commands, controller } = registerCommands({ isChangingApiServer: () => saving });
    const command = commands.get("sign-in-on-this-device");
    expect(command?.checkCallback?.(true)).toBe(false);
    expect(command?.checkCallback?.(false)).toBe(false);
    expect(controller.beginDeviceLogin).not.toHaveBeenCalled();
    expect(getNotices()).toEqual([]);

    saving = false;
    expect(command?.checkCallback?.(true)).toBe(true);
    expect(command?.checkCallback?.(false)).toBe(true);
    expect(controller.beginDeviceLogin).toHaveBeenCalledTimes(1);
  });

  it("requires confirmation before disconnecting the vault from the command palette", async () => {
    const disconnectRemoteVault = vi.fn(async () => {});
    const { commands } = registerCommands({ disconnectRemoteVault });
    const disconnectCommand = commands.get("disconnect-vault");

    const cancelRun = disconnectCommand?.callback?.();
    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]?.titleEl.text).toBe(t("vault.disconnectConfirmTitle"));
    expect(getCreatedElementTexts()).toContain(t("vault.disconnectConfirm"));
    await findLatestButton(t("cancel"))?.click();
    await cancelRun;
    expect(disconnectRemoteVault).not.toHaveBeenCalled();

    const confirmRun = disconnectCommand?.callback?.();
    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("vault.disconnect"))?.click();
    await confirmRun;
    expect(disconnectRemoteVault).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(0);
  });

  it("requires a single confirmation before signing out from the command palette", async () => {
    const signOutDevice = vi.fn(async () => {});
    const { commands } = registerCommands({ signOutDevice });
    const signOutCommand = commands.get("sign-out-on-this-device");

    const cancelRun = signOutCommand?.callback?.();
    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]?.titleEl.text).toBe(t("auth.signOutConfirmTitle"));
    expect(getCreatedElementTexts()).toContain(t("auth.signOutConfirm"));
    await findLatestButton(t("cancel"))?.click();
    await cancelRun;
    expect(signOutDevice).not.toHaveBeenCalled();

    const confirmRun = signOutCommand?.callback?.();
    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("auth.signOut"))?.click();
    await confirmRun;
    expect(signOutDevice).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(0);
  });
});

describe("registerSynchCommands", () => {
  beforeEach(resetObsidianMocks);

  it("registers stop-sync, start-sync, open-sync-logs, and open-deleted-files commands", () => {
    const { commands } = registerCommands();

    expect(commands.get("stop-sync")?.name).toBe(t("sync.stop"));
    expect(commands.get("start-sync")?.name).toBe(t("sync.start"));
    expect(commands.get("open-sync-logs")?.name).toBe(t("diagnostics.openCommand"));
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

it("relabels existing commands without replacing callbacks or losing the Obsidian prefix", () => {
  const plugin = createMockPlugin();
  const commands = new Map<string, Command>();
  Object.assign(plugin, {
    addCommand(command: Command) {
      const registered = { ...command, name: "Synchrun: " + command.name };
      commands.set(command.id, registered);
      return registered;
    },
  });
  const controller = createCommandController();
  try {
    setSynchLanguagePreference("en");
    const showStatus = vi.fn();
    const initialize = vi.fn();
    const refresh = registerSynchCommands(plugin, controller, { initialize, showMenu: showStatus });
    expect(initialize).toHaveBeenCalledWith(commands.get("show-sync-status"));
    expect(commands.get("show-sync-status")?.icon).toBe("cloud");
    commands.get("show-sync-status")?.callback?.();
    expect(showStatus).toHaveBeenCalledOnce();
    const refreshAccount = registerSynchAccountCommands(plugin, controller);
    const callback = commands.get("sync-now")?.callback;
    for (const locale of ["uk", "ru", "auto"] as const) {
      setSynchLanguagePreference(locale);
      refresh();
      refreshAccount();
      expect(commands.get("show-sync-status")?.name).toBe("Synchrun: " + t("status.show"));
      expect(commands.get("sync-now")?.name).toBe("Synchrun: " + t("sync.now"));
      expect(commands.get("sync-now")?.callback).toBe(callback);
      expect(commands.get("disconnect-vault")?.name).toBe("Synchrun: " + t("vault.disconnect"));
    }
  } finally {
    setSynchLanguagePreference("auto");
  }
});
