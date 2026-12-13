import { decryptSyncMetadata } from "@synch/sync-runtime/testing/crypto";
import { SyncTokenManager } from "@synch/sync-client/remote";
import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createDexieSyncStore, readDexieSyncStoreConnection } from "../adapters/dexie-store";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { t } from "../i18n";
import { getNotices, resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import * as connectModal from "../ui/remote-vault/connect-vault-modal";
import { createConnectedPlugin, initializePluginController } from "./__tests__/readiness-helpers";
import { SynchPluginController } from "./plugin-controller";
import { SyncController } from "./sync-controller";

afterEach(() => {
  vi.restoreAllMocks();
  resetObsidianMocks();
});

it.each([
  { nextId: "vault-b", lateStatus: 200 },
  { nextId: "vault-b", lateStatus: 403 },
  { nextId: "vault-a", lateStatus: 200 },
  { nextId: "vault-a", lateStatus: 403 },
])("keeps the new $nextId connection after an old bootstrap returns $lateStatus", async ({ nextId, lateStatus }) => {
  const plugin = await createConnectedPlugin();
  const note = { path: "reconnected.md", stat: { mtime: 1, size: 1 } };
  let noteExists = false;
  Object.assign(plugin.app, {
    vault: {
      configDir: ".obsidian",
      adapter: {
        stat: async (path: string) => noteExists && path === note.path ? { type: "file", ctime: 1, ...note.stat } : null,
      },
      getFiles: () => noteExists ? [note] : [],
      readBinary: async () => Uint8Array.of(7).buffer,
    },
    workspace: { getLeavesOfType: () => [] },
  });
  const oldStore = await createDexieSyncStore(plugin);
  await oldStore.writeSyncConnection({
    remoteVaultId: "vault-a", localVaultId: await oldStore.readLocalVaultId(), lastPulledCursor: 12,
  });
  await oldStore.close();

  const password = "vault-password";
  const nextKey = await createPasswordWrappedRemoteVaultKey(password, {
    kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
  });
  const vault = { id: nextId, name: "New connection", activeKeyVersion: 1, createdAt: "2026-04-22" };
  const restoring = Promise.withResolvers<void>();
  const lateBootstrap = Promise.withResolvers<unknown>();
  let bootstraps = 0;
  setRequestUrlMock(async (input) => {
    if (!input || typeof input !== "object" || !("url" in input)) throw new Error("Missing URL");
    const path = new URL(String(input.url)).pathname;
    if (path === "/v1/auth/get-session") return { status: 200, json: { user: { id: "user-1" } } };
    if (path === "/v1/obsidian-plugin/version-check") {
      return { status: 200, json: { status: "ok", apiMajor: 1, minVersion: "0.0.1" } };
    }
    if (path === "/v1/organizations") return { status: 404, json: {} };
    if (path === "/v1/vaults") return { status: 200, json: { vaults: [vault] } };
    if (path === "/v1/vaults/vault-a/bootstrap" && bootstraps === 0) {
      bootstraps++;
      restoring.resolve();
      return lateBootstrap.promise;
    }
    if (path === `/v1/vaults/${nextId}/bootstrap`) {
      bootstraps++;
      return { status: 200, json: { vault, wrappers: [{
        kind: "password", userId: "user-1", revokedAt: null, envelope: nextKey.envelope,
      }] } };
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.spyOn(connectModal, "openConnectVaultModal").mockImplementation(async (_app, flow) => {
    await flow.connect(nextId, password);
    return true;
  });
  vi.spyOn(SyncController.prototype, "detachLocalVaultFromServer").mockResolvedValue();
  const startTransport = vi.spyOn(SyncTokenManager.prototype, "getTokenForActiveRemoteVault").mockRejectedValue(new Error("offline"));
  const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
  try {
    await initializePluginController(controller);
    const oldStartup = controller.ensureAutoSyncState();
    await restoring.promise;
    await controller.disconnectRemoteVault();
    await controller.connectRemoteVaultFromPrompt();
    await controller.syncNow();
    const attempts = startTransport.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    const nextConnection = await readDexieSyncStoreConnection(plugin);
    expect(nextConnection?.remoteVaultId).toBe(nextId);

    lateBootstrap.resolve(lateStatus === 200
      ? { status: 200, json: { vault: { ...vault, id: "vault-a", name: "Old connection" }, wrappers: [] } }
      : { status: 403, json: { error: "forbidden", message: "Old grant revoked" } });
    await oldStartup;

    expect(bootstraps).toBe(2);
    expect(startTransport).toHaveBeenCalledTimes(attempts);
    expect(controller.hasConnectedRemoteVault()).toBe(true);
    expect(controller.getRemoteVaultStatusLabel()).toBe(t("vault.loaded", { label: vault.name }));
    expect(await readDexieSyncStoreConnection(plugin)).toEqual(nextConnection);
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual({ remoteVaultKey: nextKey.remoteVaultKey });
    expect(getNotices().map((notice) => notice.message)).not.toContain(t("vault.remoteAccessUnavailable"));

    // Check the key used for a real edit after the stale response, as well as the stored key.
    noteExists = true;
    await controller.syncNow();
    const store = await createDexieSyncStore(plugin);
    try {
      const [edit] = await store.listDirtyEntries();
      if (!edit) throw new Error("Expected a queued note");
      const metadata = await decryptSyncMetadata(nextKey.remoteVaultKey, edit.encryptedMetadata, {
        entryId: edit.entryId, revision: edit.baseRevision + 1, op: edit.op, blobId: edit.blobId,
      });
      expect(metadata.path).toBe(note.path);
    } finally {
      await store.close();
    }
  } finally {
    lateBootstrap.resolve({ status: 403, json: { error: "forbidden" } });
    await controller.stop();
  }
});
