import { decryptSyncMetadata } from "@synch/sync-runtime/testing/crypto";
import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import { afterEach, expect, it, vi } from "bun:test";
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
])(
  "keeps the new $nextId connection after an old token request returns $lateStatus",
  async ({ nextId, lateStatus }) => {
    const plugin = await createConnectedPlugin();
    const note = { path: "reconnected.md", stat: { mtime: 1, size: 1 } };
    let noteExists = false;
    const readBinary = async () => Uint8Array.of(7).buffer;
    Object.assign(plugin.app, {
      vault: {
        configDir: ".obsidian",
        adapter: {
          readBinary,
          stat: async (path: string) =>
            noteExists && path === note.path ? { type: "file", ctime: 1, ...note.stat } : null,
        },
        getFiles: () => (noteExists ? [note] : []),
        readBinary,
      },
      workspace: { getLeavesOfType: () => [] },
    });
    const oldStore = await createDexieSyncStore(plugin);
    const localVaultId = await oldStore.readLocalVaultId();
    await oldStore.writeSyncConnection({
      remoteVaultId: "vault-a",
      localVaultId,
      lastPulledCursor: 12,
    });
    await oldStore.close();

    const password = "vault-password";
    const nextKey = await createPasswordWrappedRemoteVaultKey(password, {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const vault = {
      id: nextId,
      name: "New connection",
      activeKeyVersion: 1,
      createdAt: "2026-04-22",
    };
    const tokenRequested = Promise.withResolvers<void>();
    const lateToken = Promise.withResolvers<unknown>();
    let bootstraps = 0;
    const tokenRequests: unknown[] = [];
    setRequestUrlMock(async (input) => {
      if (!input || typeof input !== "object" || !("url" in input)) throw new Error("Missing URL");
      const path = new URL(String(input.url)).pathname;
      if (path === "/v1/auth/get-session") return { status: 200, json: { user: { id: "user-1" } } };
      if (path === "/v1/organizations") return { status: 404, json: {} };
      if (path === "/v1/vaults") return { status: 200, json: { vaults: [vault] } };
      if (path === "/v1/sync/token") {
        if (!("body" in input) || typeof input.body !== "string")
          throw new Error("Missing token request body");
        const parsedBody = JSON.parse(input.body) as {
          vaultId?: string;
          localVaultId?: string;
          resumeSync?: boolean;
        };
        tokenRequests.push(parsedBody);
        // Force a runtime refresh after startup verified the original session.
        if (tokenRequests.length === 1)
          return {
            status: 200,
            json: {
              token: "expiring",
              vaultId: "vault-a",
              localVaultId,
              expiresAt: Math.floor(Date.now() / 1000) + 10,
            },
          };
        if (parsedBody.resumeSync) {
          return {
            status: 200,
            json: {
              token: "resume-token",
              vaultId: parsedBody.vaultId,
              localVaultId: parsedBody.localVaultId,
              expiresAt: Math.floor(Date.now() / 1000) + 120,
            },
          };
        }
        if (tokenRequests.length > 2) throw new Error("offline");
        tokenRequested.resolve();
        return lateToken.promise;
      }
      if (path === `/v1/vaults/${nextId}/bootstrap`) {
        bootstraps++;
        return {
          status: 200,
          json: {
            vault,
            wrappers: [
              {
                kind: "password",
                userId: "user-1",
                revokedAt: null,
                envelope: nextKey.envelope,
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.spyOn(connectModal, "openConnectVaultModal").mockImplementation(async (_app, flow) => {
      await flow.connect(nextId, password);
      return true;
    });
    vi.spyOn(SyncController.prototype, "detachLocalVaultFromServer").mockResolvedValue();
    const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
    try {
      await initializePluginController(controller);
      const oldStartup = controller.ensureAutoSyncState();
      await tokenRequested.promise;
      expect(tokenRequests).toEqual(Array(2).fill({ vaultId: "vault-a", localVaultId }));
      await controller.disconnectRemoteVault();
      // Connecting opens the replacement store while leaving sync paused until Start sync.
      // Release the old token request only once the replacement store has opened and sync starts.
      await controller.connectRemoteVaultFromPrompt();
      const nextConnection = await readDexieSyncStoreConnection(plugin);
      expect(nextConnection?.remoteVaultId).toBe(nextId);

      const startSyncEntered = Promise.withResolvers<void>();
      const start = SyncController.prototype.ensureAutoSyncState;
      vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockImplementationOnce(function (
        this: SyncController,
      ) {
        startSyncEntered.resolve();
        return start.call(this);
      });
      const startSync = controller.setSyncEnabled(true);
      await startSyncEntered.promise;

      lateToken.resolve(
        lateStatus === 200
          ? {
              status: 200,
              json: {
                token: "old-token",
                vaultId: "vault-a",
                localVaultId,
                expiresAt: Math.floor(Date.now() / 1000) + 120,
              },
            }
          : { status: 403, json: { error: "forbidden", message: "Old grant revoked" } },
      );
      await Promise.all([oldStartup, startSync]);
      await controller.syncNow();

      expect(bootstraps).toBe(1);
      expect(tokenRequests.length).toBeGreaterThan(2);
      for (const request of tokenRequests.slice(2)) {
        expect(request).toMatchObject({
          vaultId: nextId,
          localVaultId: nextConnection?.localVaultId,
        });
      }
      expect(controller.hasConnectedRemoteVault()).toBe(true);
      expect(controller.getRemoteVaultStatusLabel()).toBe(t("vault.loaded", { label: vault.name }));
      expect(await readDexieSyncStoreConnection(plugin)).toEqual(nextConnection);
      expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual({
        remoteVaultKey: nextKey.remoteVaultKey,
      });
      expect(getNotices().map((notice) => notice.message)).not.toContain(
        t("vault.remoteAccessUnavailable"),
      );

      // Check the key used for a real edit after the stale response, as well as the stored key.
      noteExists = true;
      await controller.syncNow();
      const store = await createDexieSyncStore(plugin);
      try {
        const [edit] = await store.listDirtyEntries();
        if (!edit) throw new Error("Expected a queued note");
        const metadata = await decryptSyncMetadata(nextKey.remoteVaultKey, edit.encryptedMetadata, {
          entryId: edit.entryId,
          revision: edit.baseRevision + 1,
          op: edit.op,
          blobId: edit.blobId,
        });
        expect(metadata.path).toBe(note.path);
      } finally {
        await store.close();
      }
    } finally {
      lateToken.resolve({ status: 403, json: { error: "forbidden" } });
      await controller.stop();
    }
  },
);
