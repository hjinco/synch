import type { Command, Plugin } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../i18n";
import {
  App,
  findLatestButton,
  getCreatedElementTexts,
  getOpenModals,
  resetObsidianMocks,
} from "../test-stubs/obsidian";
import { registerSynchAccountCommands, type SynchCommandController } from "./commands";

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
    syncNow: vi.fn(async () => {}),
    ...overrides,
  };
}

function registerCommands(controller: SynchCommandController): Map<string, Command> {
  const commands = new Map<string, Command>();
  const plugin = {
    app: new App(),
    addCommand: (command: Command) => {
      commands.set(command.id, command);
      return command;
    },
  } as unknown as Plugin;
  registerSynchAccountCommands(plugin, controller);
  return commands;
}

describe("registerSynchAccountCommands", () => {
  beforeEach(resetObsidianMocks);

  it("requires confirmation before disconnecting the vault from the command palette", async () => {
    const disconnectRemoteVault = vi.fn(async () => {});
    const commands = registerCommands(createCommandController({ disconnectRemoteVault }));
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
    const commands = registerCommands(createCommandController({ signOutDevice }));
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
