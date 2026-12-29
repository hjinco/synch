import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import {
  createMockPlugin,
  findLatestButton,
  getCreatedElementTexts,
  getCreatedElements,
  getOpenModals,
  getDropdownComponents,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
  setLanguage,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { ApiRequestError } from "@synch/sync-client/http";
import type { SharingManager } from "@synch/sync-client/remote";
import type { RemoteVaultPort } from "./ports";
import {
  SynchRemoteVaultController,
  type RemoteVaultSyncPort,
  type SynchRemoteVaultControllerDeps,
} from "./remote-vault-controller";

beforeEach(resetObsidianMocks);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SynchRemoteVaultController", () => {
  it("opens remote vault management in the current Synch web locale", () => {
    setLanguage("ko");
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    const { controller } = connectionFixture("owner", []);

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
  const bootstrap = vi.fn(async (_input, beforeActivate) => { await beforeActivate?.(); });
  const createRemoteVault = vi.fn(async (_input: unknown, _onCreated: (id: string) => void) => {});
  const listCreatableOrganizations = vi.fn(async () => []);
  const deps: SynchRemoteVaultControllerDeps = {
    plugin,
    remoteVaultManager: {
      bootstrapRemoteVault: bootstrap,
      createRemoteVault,
      listCreatableOrganizations,
    } as unknown as RemoteVaultPort,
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
    ensureAutoSyncState: vi.fn(async () => {}),
    resetSyncConnection: vi.fn(async () => {}),
    notifyError: vi.fn(),
  };
  return { controller: new SynchRemoteVaultController(deps), deps, bootstrap, createRemoteVault };
}

describe("connection flow wiring", () => {
  it("warns before connecting a non-empty personal vault and starting sync", async () => {
    const { controller, deps, bootstrap } = connectionFixture("owner", ["note.md"]);
    const result = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    await latestButton("Notes").click();
    expect(getCreatedElementTexts()).toContain(t("vault.nonEmptyPersonalWarning"));
    expect(getToggleComponents()).toHaveLength(0);
    expect(latestButton(t("vault.connect")).disabled).toBe(false);
    await getTextComponents().at(-1)?.change("my password");
    await latestButton(t("vault.connect")).click();
    await result;
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
    expect(deps.ensureAutoSyncState).toHaveBeenCalledOnce();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("applies the current sync setting after creating a remote vault", async () => {
    const { controller, deps, createRemoteVault } = connectionFixture("owner", []);
    Object.assign(deps.plugin.app.vault, { getName: () => "   " });
    const result = controller.createRemoteVaultFromPrompt();
    await nextTask();
    const [nameInput, passwordInput, confirmInput] = getTextComponents().slice(-3);
    expect(nameInput?.value).toBe("");
    await nameInput?.change("Personal");
    await passwordInput?.change("correct horse battery staple");
    await confirmInput?.change("correct horse battery staple");
    await getToggleComponents()[0]?.change(true);
    await latestButton(t("vault.create")).click();
    await result;
    expect(createRemoteVault).toHaveBeenCalledOnce();
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
    expect(deps.ensureAutoSyncState).toHaveBeenCalledOnce();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("keeps create vault modal open with inline error when server creation fails", async () => {
    const { controller, deps, createRemoteVault } = connectionFixture("owner", []);
    setLanguage("ko");
    createRemoteVault.mockRejectedValueOnce(new ApiRequestError(403, "vault_limit_exceeded", "Vault limit reached"));

    const flowPromise = controller.createRemoteVaultFromPrompt();
    await nextTask();

    const [nameInput, passwordInput, confirmInput] = getTextComponents().slice(-3);
    await nameInput?.change("Personal");
    await passwordInput?.change("correct horse battery staple");
    await confirmInput?.change("correct horse battery staple");
    await getToggleComponents()[0]?.change(true);
    await latestButton(t("vault.create")).click();

    expect(createRemoteVault).toHaveBeenCalledOnce();
    for (const input of [passwordInput, confirmInput]) {
      expect(input?.inputEl.getAttribute("aria-invalid")).toBeNull();
    }
    expect(getOpenModals()).toHaveLength(1);
    expect(
      getCreatedElements().some(
        (el) => el.classes.includes("synch-modal-error") && el.text === t("error.code.vault_limit_exceeded"),
      ),
    ).toBe(true);
    expect(deps.notifyError).not.toHaveBeenCalled();

    getOpenModals().at(-1)?.close();
    await flowPromise;
  });

  it("retries connection without creating another vault after the server returned an ID", async () => {
    const { controller, deps, createRemoteVault, bootstrap } = connectionFixture("owner", []);
    createRemoteVault.mockImplementationOnce(async (_, onCreated) => {
      onCreated("created");
      throw new Error("Bootstrap failed");
    });
    bootstrap.mockRejectedValueOnce(new Error("Still offline"));
    const flow = controller.createRemoteVaultFromPrompt();
    await nextTask();
    const [name, password, confirm] = getTextComponents().slice(-3);
    await name?.change("Notes");
    await password?.change("correct horse battery staple");
    await confirm?.change("correct horse battery staple");
    await getToggleComponents()[0]?.change(true);
    await latestButton(t("vault.create")).click();

    const retry = latestButton(t("plugin.retryServer"));
    expect(getTextComponents().every((input) => input.disabled)).toBe(true);
    await retry.click();
    expect(deps.initializeSyncStoreForActiveRemoteVault).not.toHaveBeenCalled();
    await retry.click();
    await flow;
    expect(createRemoteVault).toHaveBeenCalledOnce();
    expect(bootstrap).toHaveBeenCalledTimes(2);
    for (const [input] of bootstrap.mock.calls) {
      expect(input).toEqual({ vaultId: "created", password: "correct horse battery staple" });
    }
    expect(deps.initializeSyncStoreForActiveRemoteVault).toHaveBeenCalledOnce();
    expect(deps.ensureAutoSyncState).toHaveBeenCalledOnce();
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

  it("opens Create Vault with the local name from the empty picker", async () => {
    const { controller, deps, createRemoteVault } = connectionFixture("owner", []);
    Object.assign(deps.plugin.app.vault, { getName: () => "Notes Vault" });
    deps.createVaultAccessContext = vi.fn(async () => ({
      manager: { client: { organizations: async () => [] } } as unknown as SharingManager,
      isCurrentAccount: () => true,
    }));

    const flowPromise = controller.connectRemoteVaultFromPrompt();
    await nextTask();
    expect(getCreatedElementTexts()).toContain(t("vault.noVaults"));
    await latestButton(t("vault.create")).click();
    await nextTask();
    expect(getTextComponents()[0]?.value).toBe("Notes Vault");
    expect(getOpenModals().at(-1)?.titleEl.text).toBe(t("vault.createHeader"));

    getOpenModals().at(-1)?.close();
    await flowPromise;
    expect(createRemoteVault).not.toHaveBeenCalled();
    expect(deps.ensureAutoSyncState).not.toHaveBeenCalled();
  });
});

describe("pre-flight vault limit checks", () => {
  function fullOrganizationFixture() {
    const fixture = connectionFixture("owner", []);
    const { remoteVaultManager } = fixture.deps;
    remoteVaultManager.listCreatableOrganizations = async () => [{
      id: "org-1",
      name: "Personal",
      role: "owner",
      billingUrl: "https://other.example/billing",
      plan: {
        id: "free",
        name: "Sync Free",
        limits: { syncedVaults: 1, storageLimitBytes: 30_000_000 },
      },
    }];
    remoteVaultManager.listRemoteVaults = async () => [{
      id: "v-1",
      organizationId: "org-1",
      name: "Existing",
      activeKeyVersion: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    }];
    return fixture;
  }

  it("offers only organizations that still have room for a vault", async () => {
    const { controller, deps } = fullOrganizationFixture();
    const manager = deps.remoteVaultManager;
    const [full] = await manager.listCreatableOrganizations();
    manager.listCreatableOrganizations = async () => [full, { ...full, id: "org-2", name: "Team" }];

    const flow = controller.createRemoteVaultFromPrompt();
    await nextTask();
    expect(getDropdownComponents()[0]?.options).toEqual(new Map([["org-2", "Team"]]));
    getOpenModals().at(-1)?.close();
    await flow;
  });

  it("shows a limit modal with a localized Upgrade button before opening the create-vault password form", async () => {
    setLanguage("ko");
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    const { controller, deps, createRemoteVault } = fullOrganizationFixture();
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

  it("hides billing on self-hosted servers even when they supply a billing link", async () => {
    const { controller, deps, createRemoteVault } = fullOrganizationFixture();
    deps.getApiBaseUrl = () => "https://sync.example.com";
    const flow = controller.createRemoteVaultFromPrompt();
    await nextTask();

    expect(getTextComponents()).toHaveLength(0);
    expect(findLatestButton(t("subscription.upgrade"))).toBeUndefined();
    await latestButton(t("close")).click();
    await flow;

    expect(createRemoteVault).not.toHaveBeenCalled();
  });
});
