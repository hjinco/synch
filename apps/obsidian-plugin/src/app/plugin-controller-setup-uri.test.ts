import { randomBytes } from "@synch/vault-crypto";
import type { Command } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { createEncryptedSetupUri } from "../setup-uri/codec";
import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import {
  createMockPlugin,
  findButton,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
  setRequestUrlMock,
} from "../test-stubs/obsidian";
import { t } from "../i18n";
import { registerSynchAccountCommands } from "../ui/commands";
import { SynchPluginController } from "./plugin-controller";

const FAST_KDF = { memoryKiB: 8, iterations: 1, parallelism: 1 };

async function flushTasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

describe("SynchPluginController Setup URI & health checks", () => {
  beforeEach(resetObsidianMocks);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks updateApiBaseUrl when /health fails and preserves the previous server URL", async () => {
    const plugin = createMockPlugin();
    let storedData: Record<string, unknown> = {
      [SYNCH_SETTINGS_KEY]: { apiBaseUrl: "https://existing.example.com" },
    };
    vi.spyOn(plugin, "loadData").mockImplementation(async () => storedData);
    vi.spyOn(plugin, "saveData").mockImplementation(async (next: unknown) => {
      storedData = next as Record<string, unknown>;
    });

    const controller = new SynchPluginController({
      plugin,
      refreshUi: () => {},
    });
    await controller.initialize(Promise.resolve());
    await controller.waitForStartup();

    setRequestUrlMock(async () => ({ status: 200, json: { ok: true, service: "wrong-service" } }));
    await expect(controller.updateApiBaseUrl("https://bad.example.com")).rejects.toThrow(
      "synch-api",
    );
    expect(controller.getApiBaseUrl()).toBe("https://existing.example.com");

    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "0.8.2" },
    }));
    await controller.updateApiBaseUrl("https://good.example.com/");
    expect(controller.getApiBaseUrl()).toBe("https://good.example.com");
    await controller.stop();
  });

  it("imports a Setup URI, verifies /health, saves server URL, and auto-connects the vault after login", async () => {
    const plugin = createMockPlugin();
    Object.assign(plugin.app, {
      vault: {
        configDir: ".test-config",
        getFiles: () => [],
        adapter: { list: async () => ({ files: [], folders: [] }) },
      },
    });
    let storedData: Record<string, unknown> = {
      [SYNCH_SETTINGS_KEY]: { apiBaseUrl: "https://api.synch.run" },
    };
    vi.spyOn(plugin, "loadData").mockImplementation(async () => storedData);
    vi.spyOn(plugin, "saveData").mockImplementation(async (next: unknown) => {
      storedData = next as Record<string, unknown>;
    });

    const controller = new SynchPluginController({
      plugin,
      refreshUi: () => {},
    });
    await controller.initialize(Promise.resolve());
    await controller.waitForStartup();

    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://selfhosted.example.com",
      vaultId: "vault-imported",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: "valid-setup-code",
      kdfOverrides: FAST_KDF,
    });

    setRequestUrlMock(async (input) => {
      const { url } = input as { url: string };
      if (url.endsWith("/health")) {
        return { status: 200, json: { ok: true, service: "synch-api", version: "0.8.2" } };
      }
      return { status: 404, json: null };
    });

    const connectSpy = vi
      .spyOn(controller["remoteVaultManager"], "connectRemoteVaultWithKey")
      .mockImplementation(async (_input, beforeActivate) => {
        await beforeActivate?.();
        return {
          vaultId: "vault-imported",
          vaultName: "Personal Notes",
          activeKeyVersion: 1,
          bootstrappedAt: new Date().toISOString(),
        };
      });
    const initStoreSpy = vi
      .spyOn(controller["readinessCoordinator"], "initializeSyncStoreForActiveRemoteVault")
      .mockResolvedValue();
    vi.spyOn(controller["readinessCoordinator"], "ensureAutoSyncState").mockResolvedValue();

    // Stub device login to simulate successful browser approval.
    const authManager = controller["authManager"];
    vi.spyOn(authManager, "beginDeviceLogin").mockImplementation(async () => {
      Object.assign(authManager, {
        authSessionToken: "approved-session-token",
        status: { state: "signed_in", displayName: "Alice" },
      });
      return true;
    });

    await controller.openImportSetupUri(uri);
    await flushTasks();

    await getToggleComponents()[0]?.change(true);
    await getTextComponents()[0]?.change("valid-setup-code");
    await findButton(t("setupUri.importSubmit"))?.click();
    await flushTasks();

    expect(controller.getApiBaseUrl()).toBe("https://selfhosted.example.com");
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const callArg = connectSpy.mock.calls[0]?.[0];
    expect(callArg?.vaultId).toBe("vault-imported");
    expect(callArg?.remoteVaultKey.byteLength).toBe(32);
    expect(initStoreSpy).toHaveBeenCalledTimes(1);
    expect(controller.isPendingInitialSync()).toBe(true);

    await controller.stop();
  });

  it("exposes export-device-setup command only when a remote vault is connected", () => {
    const plugin = createMockPlugin();
    const commands = new Map<string, Command>();
    plugin.addCommand = ((cmd: Command) => {
      commands.set(cmd.id, cmd);
      return cmd;
    }) as typeof plugin.addCommand;

    let connected = false;
    const openExportDeviceSetup = vi.fn(async () => {});
    registerSynchAccountCommands(plugin, {
      showAuthStatus: vi.fn(async () => {}),
      showRemoteVaultStatus: vi.fn(async () => {}),
      beginDeviceLogin: vi.fn(async () => {}),
      signOutDevice: vi.fn(async () => {}),
      createRemoteVaultFromPrompt: vi.fn(async () => {}),
      connectRemoteVaultFromPrompt: vi.fn(async () => {}),
      disconnectRemoteVault: vi.fn(async () => {}),
      hasConnectedRemoteVault: () => connected,
      openExportDeviceSetup,
      openVersionHistoryPane: vi.fn(async () => {}),
      openConflictPane: vi.fn(async () => {}),
      openSyncLogs: vi.fn(),
      openDeletedFiles: vi.fn(),
      isSyncEnabled: () => true,
      setSyncEnabled: vi.fn(async () => {}),
      syncNow: vi.fn(async () => {}),
    });

    const exportCmd = commands.get("export-device-setup");
    expect(exportCmd).toBeDefined();
    expect(exportCmd?.checkCallback?.(true)).toBe(false);
    expect(openExportDeviceSetup).not.toHaveBeenCalled();

    connected = true;
    expect(exportCmd?.checkCallback?.(true)).toBe(true);
    expect(exportCmd?.checkCallback?.(false)).toBe(true);
    expect(openExportDeviceSetup).toHaveBeenCalledTimes(1);
  });
});
