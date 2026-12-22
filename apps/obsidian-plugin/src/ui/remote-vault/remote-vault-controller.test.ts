import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import {
  createMockPlugin,
  findLatestButton,
  getCreatedElementTexts,
  getOpenModals,
  getTextComponents,
  getToggleComponents,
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
      pauseSyncForInitialSetup: vi.fn(async () => {}),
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
  const bootstrap = vi.fn(async (_input, beforeActivate) => {
    await beforeActivate();
  });
  const createRemoteVault = vi.fn(async () => {});
  const listCreatableOrganizations = vi.fn(async () => []);
  const deps: SynchRemoteVaultControllerDeps = {
    plugin,
    remoteVaultManager: {
      bootstrapRemoteVault: bootstrap,
      createRemoteVault,
      listCreatableOrganizations,
    } as unknown as RemoteVaultPort,
    syncController: {} as RemoteVaultSyncPort,
    clearSyncTokenState: vi.fn(),
    getApiBaseUrl: () => "https://api.synch.run",
    getStoredRemoteVaultId: () => null,
    createVaultAccessContext: vi.fn(async () => ({
      manager: {
        client: {
          organizations: async () => [
            {
              name: "Team",
              sharing: { enabled: true },
              vaults: [
                {
                  id: "vault",
                  name: "Notes",
                  personal: role === "owner",
                  canManage: role === "owner",
                  status: "active",
                  shared: role !== "owner",
                },
              ],
            },
          ],
        },
      } as unknown as SharingManager,
      isCurrentAccount: () => true,
    })),
    hasConnectedRemoteVault: () => false,
    initializeSyncStoreForActiveRemoteVault: vi.fn(async () => {}),
    pauseSyncForInitialSetup: vi.fn(async () => {}),
    resetSyncConnection: vi.fn(async () => {}),
    notifyError: vi.fn(),
  };
  return { controller: new SynchRemoteVaultController(deps), deps, bootstrap, createRemoteVault };
}

describe("connection flow wiring", () => {
  beforeEach(resetObsidianMocks);

  it("requires confirmation for a personal vault with existing files and pauses sync after connecting", async () => {
    const { controller, deps, bootstrap } = connectionFixture("owner", ["note.md"]);
    const result = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    await latestButton("Notes").click();
    expect(getCreatedElementTexts()).toContain(t("vault.nonEmptyPersonalWarning"));
    expect(latestButton(t("vault.connect")).disabled).toBe(true);
    await getToggleComponents().at(-1)?.change(true);
    await getTextComponents().at(-1)?.change("my password");
    await latestButton(t("vault.connect")).click();
    await result;
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(deps.pauseSyncForInitialSetup).toHaveBeenCalledOnce();
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("pauses sync for initial setup after creating a remote vault", async () => {
    const { controller, deps, createRemoteVault } = connectionFixture("owner", []);
    const result = controller.createRemoteVaultFromPrompt();
    await nextTask();
    const [nameInput, passwordInput, confirmInput] = getTextComponents().slice(-3);
    await nameInput?.change("Personal");
    await passwordInput?.change("correct horse battery staple");
    await confirmInput?.change("correct horse battery staple");
    await getToggleComponents().at(-1)?.change(true);
    await latestButton(t("vault.create")).click();
    await result;
    expect(createRemoteVault).toHaveBeenCalledOnce();
    expect(deps.pauseSyncForInitialSetup).toHaveBeenCalledOnce();
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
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
    expect(deps.pauseSyncForInitialSetup).not.toHaveBeenCalled();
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

  it("prefills the local vault name when creating a remote vault and falls back to empty when missing", async () => {
    const { controller, deps } = connectionFixture("owner", []);
    const listCreatableOrganizations = vi.fn(async () => []);
    deps.remoteVaultManager = {
      ...deps.remoteVaultManager,
      listCreatableOrganizations,
    } as unknown as RemoteVaultPort;

    Object.assign(deps.plugin.app.vault, { getName: () => "Personal" });
    const first = controller.createRemoteVaultFromPrompt();
    await nextTask();
    expect(getTextComponents()[0]?.value).toBe("Personal");
    getOpenModals().at(-1)?.close();
    await first;

    resetObsidianMocks();
    Object.assign(deps.plugin.app.vault, { getName: () => "   " });
    const second = controller.createRemoteVaultFromPrompt();
    await nextTask();
    expect(getTextComponents()[0]?.value).toBe("");
    getOpenModals().at(-1)?.close();
    await second;
  });

  it("releases vaultSetupInProgress and opens Create Vault when triggered from the empty picker", async () => {
    const { controller, deps } = connectionFixture("owner", []);
    Object.assign(deps.plugin.app.vault, { getName: () => "Notes Vault" });
    deps.createVaultAccessContext = vi.fn(async () => ({
      manager: { client: { organizations: async () => [] } } as unknown as SharingManager,
      isCurrentAccount: () => true,
    }));
    const listCreatableOrganizations = vi.fn(async () => []);
    const createRemoteVault = vi.fn(async () => ({ id: "v1", name: "Notes Vault" }));
    deps.remoteVaultManager = {
      ...deps.remoteVaultManager,
      listCreatableOrganizations,
      createRemoteVault,
    } as unknown as RemoteVaultPort;

    const flowPromise = controller.connectRemoteVaultFromPrompt();
    await nextTask();

    await latestButton(t("vault.create")).click();
    await nextTask();

    expect(listCreatableOrganizations).toHaveBeenCalledOnce();
    expect(getTextComponents()[0]?.value).toBe("Notes Vault");
    expect(getCreatedElementTexts()).toContain(t("vault.createHint"));

    getOpenModals().at(-1)?.close();
    await flowPromise;
    expect(createRemoteVault).not.toHaveBeenCalled();
  });
});

describe("pre-flight vault limit checks", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function creationFixture(
    organizations: Awaited<ReturnType<RemoteVaultPort["listCreatableOrganizations"]>>,
    vaults: {
      id: string;
      organizationId: string;
      name: string;
      activeKeyVersion: number;
      createdAt: string;
    }[],
  ) {
    const createRemoteVault = vi.fn();
    const deps: SynchRemoteVaultControllerDeps = {
      plugin: createMockPlugin(),
      remoteVaultManager: {
        listCreatableOrganizations: vi.fn(async () => organizations),
        listRemoteVaults: vi.fn(async () => vaults),
        createRemoteVault,
      } as unknown as RemoteVaultPort,
      syncController: {} as RemoteVaultSyncPort,
      clearSyncTokenState: vi.fn(),
      getApiBaseUrl: () => "https://api.synch.run",
      getStoredRemoteVaultId: () => null,
      createVaultAccessContext: vi.fn(),
      hasConnectedRemoteVault: () => false,
      initializeSyncStoreForActiveRemoteVault: vi.fn(async () => {}),
      pauseSyncForInitialSetup: vi.fn(async () => {}),
      resetSyncConnection: vi.fn(async () => {}),
      notifyError: vi.fn(),
    };
    return { controller: new SynchRemoteVaultController(deps), deps, createRemoteVault };
  }

  it("shows a limit modal with a localized Upgrade button before opening the create-vault password form", async () => {
    setLanguage("ko");
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    const { controller, deps, createRemoteVault } = creationFixture(
      [
        {
          id: "org-1",
          name: "Personal",
          role: "owner",
          billingUrl: "https://synch.run/billing?organizationId=org-1",
          plan: {
            id: "free",
            name: "Sync Free",
            limits: { syncedVaults: 1, storageLimitBytes: 30_000_000 },
          },
        },
      ],
      [
        {
          id: "v-1",
          organizationId: "org-1",
          name: "Existing",
          activeKeyVersion: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    );

    const flow = controller.createRemoteVaultFromPrompt();
    await nextTask();

    expect(getTextComponents()).toHaveLength(0);
    expect(getCreatedElementTexts()).toContain(
      t("vault.limitReachedDesc", { plan: "Sync Free", limit: 1 }),
    );
    await latestButton(t("subscription.upgrade")).click();
    await flow;

    expect(open).toHaveBeenCalledWith(
      "https://synch.run/ko/billing?organizationId=org-1",
      "_external",
      "noopener,noreferrer",
    );
    expect(createRemoteVault).not.toHaveBeenCalled();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("hides the Upgrade button on self-hosted instances with no billingUrl", async () => {
    const { controller, createRemoteVault } = creationFixture(
      [
        {
          id: "org-1",
          name: "Self Hosted",
          role: "owner",
          billingUrl: null,
          plan: {
            id: "free",
            name: "Sync Free",
            limits: { syncedVaults: 1, storageLimitBytes: 30_000_000 },
          },
        },
      ],
      [
        {
          id: "v-1",
          organizationId: "org-1",
          name: "Existing",
          activeKeyVersion: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    );

    const flow = controller.createRemoteVaultFromPrompt();
    await nextTask();

    expect(getTextComponents()).toHaveLength(0);
    expect(findLatestButton(t("subscription.upgrade"))).toBeUndefined();
    await latestButton(t("close")).click();
    await flow;

    expect(createRemoteVault).not.toHaveBeenCalled();
  });
});
