import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import {
  createMockPlugin,
  findLatestButton,
  getCreatedElementTexts,
  getOpenModals,
  getTextComponents,
  resetObsidianMocks,
  setLanguage,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import type { SharingManager } from "@synch/sync-client/remote";
import type { RemoteVaultPort } from "./ports";
import {
  SynchRemoteVaultController,
  type RemoteVaultSyncPort,
  type SynchRemoteVaultControllerDeps,
} from "./remote-vault-controller";

describe("SynchRemoteVaultController", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens remote vault management in the current Synch web locale", () => {
    setLanguage("ko");
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    const controller = new SynchRemoteVaultController({
      plugin: createMockPlugin(),
      remoteVaultManager: {} as RemoteVaultPort,
      syncController: {} as RemoteVaultSyncPort,
      clearSyncTokenState: vi.fn(),
      getApiBaseUrl: () => "https://api.synch.run",
      getStoredRemoteVaultId: () => null,
      createVaultAccessContext: vi.fn(),
      hasConnectedRemoteVault: () => false,
      initializeSyncStoreForActiveRemoteVault: vi.fn(async () => {}),
      ensureAutoSyncState: vi.fn(async () => {}),
      resetSyncConnection: vi.fn(async () => {}),
      notifyError: vi.fn(),
    });

    controller.openRemoteVaultManagementPage();

    expect(open).toHaveBeenCalledWith(
      "https://api.synch.run/vaults?lang=ko",
      "_external",
      "noopener,noreferrer",
    );
  });
});

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const latestButton = (text: string) => findLatestButton(text)!;

function connectionFixture(role: "owner" | "member", files: string[]) {
  const plugin = createMockPlugin();
  Object.assign(plugin.app, {
    vault: {
      configDir: ".obsidian",
      getFiles: () => files.map((path) => ({ path })),
      adapter: { list: async () => ({ files: [], folders: [] }) },
    },
  });
  const bootstrap = vi.fn(async (_input, beforeActivate) => { await beforeActivate(); });
  const deps: SynchRemoteVaultControllerDeps = {
    plugin,
    remoteVaultManager: { bootstrapRemoteVault: bootstrap } as unknown as RemoteVaultPort,
    syncController: {} as RemoteVaultSyncPort,
    clearSyncTokenState: vi.fn(), getApiBaseUrl: () => "https://api.synch.run",
    getStoredRemoteVaultId: () => null,
    createVaultAccessContext: vi.fn(async () => ({
      manager: { client: { organizations: async () => [{
        name: "Team", sharing: { enabled: true },
        vaults: [{ id: "vault", name: "Notes", personal: role === "owner", canManage: role === "owner", status: "active", shared: role !== "owner" }],
      }] } } as unknown as SharingManager,
      isCurrentAccount: () => true,
    })),
    hasConnectedRemoteVault: () => false,
    initializeSyncStoreForActiveRemoteVault: vi.fn(async () => {}),
    ensureAutoSyncState: vi.fn(async () => {}), resetSyncConnection: vi.fn(async () => {}),
    notifyError: vi.fn(),
  };
  return { controller: new SynchRemoteVaultController(deps), deps, bootstrap };
}

describe("connection flow wiring", () => {
  beforeEach(resetObsidianMocks);

  it("connects a personal vault with existing files and starts sync on submission", async () => {
    const { controller, deps, bootstrap } = connectionFixture("owner", ["note.md"]);
    const result = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    await latestButton("Notes").click();
    await getTextComponents().at(-1)?.change("my password");
    await latestButton(t("vault.connect")).click();
    await result;
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
    expect(deps.ensureAutoSyncState).toHaveBeenCalledOnce();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("blocks invited vaults before asking for a password", async () => {
    const { controller, deps, bootstrap } = connectionFixture("member", ["note.md"]);
    const result = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    await latestButton("Notes").click();
    expect(getCreatedElementTexts()).toContain(t("vault.invitedNeedsEmpty"));
    expect(getTextComponents()).toHaveLength(0);
    getOpenModals().at(-1)?.close();
    await result;
    expect(bootstrap).not.toHaveBeenCalled();
    expect(deps.ensureAutoSyncState).not.toHaveBeenCalled();
  });

  it("prevents overlapping setup flows and allows reopening after cancellation", async () => {
    const { controller, deps } = connectionFixture("owner", []);
    const first = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    await controller.connectRemoteVaultFromPrompt();
    await controller.createRemoteVaultFromPrompt();
    expect(deps.createVaultAccessContext).toHaveBeenCalledOnce();
    getOpenModals().at(-1)?.close();
    await first;
    const second = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    expect(deps.createVaultAccessContext).toHaveBeenCalledTimes(2);
    getOpenModals().at(-1)?.close();
    await second;
  });

  it("keeps create vault modal open with inline error when server creation fails", async () => {
    const { controller, deps } = connectionFixture("owner", []);
    const createRemoteVault = vi.fn(async () => {
      throw new Error("Vault limit reached");
    });
    Object.assign(deps.remoteVaultManager, {
      listCreatableOrganizations: vi.fn(async () => []),
      createRemoteVault,
    });

    const flowPromise = controller.createRemoteVaultFromPrompt();
    await nextTask();

    const [nameInput, passwordInput, confirmPasswordInput] = getTextComponents();
    const { getToggleComponents, getCreatedElements } = await import("../../test-stubs/obsidian");
    await nameInput?.change("Personal");
    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    await getToggleComponents()[0]?.change(true);
    await latestButton(t("vault.create")).click();

    expect(createRemoteVault).toHaveBeenCalledOnce();
    expect(getOpenModals()).toHaveLength(1);
    expect(
      getCreatedElements().some(
        (el) => el.classes.includes("synch-modal-error") && el.text === "Vault limit reached",
      ),
    ).toBe(true);
    expect(deps.notifyError).not.toHaveBeenCalled();

    getOpenModals().at(-1)?.close();
    await flowPromise;
  });
});
