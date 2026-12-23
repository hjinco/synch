import { pushNow } from "../support/scheduler";
import { testScan, testPull, testPush } from "../support/operations";
import { useTestTimers } from "../support/clock/timers";
import { DEFAULT_SYNC_FILE_RULES, shouldSyncPath } from "@synch/sync-runtime/rules";
import { DeviceFileRulesChangedError } from "../../src/rules/device-file-rules-version";
import type { SyncBlobClient } from "../../src/transport/transfer/blob-client";
import { describe, expect, it, vi } from "bun:test";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
import {
  createBlobClient,
  createCommit,
  createRealtimeSession,
  createToken,
  createVaultAdapter,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  TEST_VAULT_KEY,
} from "../support/scenarios/pull";

function setup() {
  const store = createTestSyncStore();
  const vault = createVaultAdapter();
  const blobs: Record<string, Uint8Array> = {};
  const client = createBlobClient({ blobs });
  const download = vi.spyOn(client, "downloadBlob");
  const fileRules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Archive"], includePdf: false };
  const common = {
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    fileRules,
    contentRuntime: createTestContentRuntime(),
  };
  const scan = {
    ...common,
    scanner: {
      listFiles: async () =>
        [...vault.files]
          .filter(([path]) => shouldSyncPath(path, fileRules, ".obsidian"))
          .map(([path, bytes]) => ({
            path,
            mtime: 1,
            size: bytes.length,
            readBytes: () => vault.readBytes(path),
          })),
    },
  };
  const reconcile = () => testScan(scan).reconcileOnce();
  const pull = (resolvePath?: (path: string) => Promise<string>) =>
    testPull({
      ...common,
      scan,
      resolvePath,
      getSyncToken: async () => createToken(),
      vaultAdapter: vault,
      blobClient: client,
    });
  async function commit(path: string, entryId: string, cursor: number, contents: string) {
    const revision = 1;
    const blobId = entryId + "-" + revision;
    blobs[blobId] = await encryptTestBlob(blobId, new TextEncoder().encode(contents));
    return createCommit({
      entryId,
      revision,
      cursor,
      blobId,
      op: "upsert",
      encryptedMetadata: await encryptRemoteMetadata({
        path,
        entryId,
        revision,
        blobId,
        deleted: false,
        hash: await hashText(contents),
      }),
    });
  }
  const uploadBlob = vi.fn<SyncBlobClient["uploadBlob"]>(async () => {});
  const push = () =>
    testPush({
      ...common,
      getSyncToken: async () => createToken(),
      fileReader: vault,
      blobClient: { uploadBlob },
    });
  return { fileRules, pull, push, reconcile, commit, download, uploadBlob, store, vault };
}

function session(cursor: number, ...pages: ReturnType<typeof createCommit>[][]) {
  return createRealtimeSession({
    pages: pages.map((commits) => ({ cursor, hasMore: false, commits })),
  });
}

describe("device file selection", () => {
  it("rejects an HTTP upload retry after the same JS store is reattached", async () => {
    const { vault, reconcile, push, uploadBlob, store } = setup();
    await vault.writeText("note.md", "local edit");
    await reconcile();
    const pending = await store.listDirtyEntries();
    const realtime = session(0);
    const send = vi.spyOn(realtime, "commitMutations");
    const onError = vi.fn();
    const loop = await push().openLoop(realtime, { onError });
    uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, beforeRequest) => {
      beforeRequest!();
      await loop.closeStore();
      await loop.attachVault(store, "vault-1");
      expect(beforeRequest).toThrow("Sync store changed during push.");
      beforeRequest!();
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during push."));
      expect(send).not.toHaveBeenCalled();
      expect(await store.listDirtyEntries()).toEqual(pending);
      expect(await store.getCursor()).toBe(0);
    } finally {
      await loop.dispose();
    }
  });

  it.each([
    [4406, "", "update_required"],
    [4401, "missing socket session", "unauthorized"],
    [4403, "vault access denied", "unauthorized"],
    [1013, "vault access temporarily unavailable", "access_unavailable"],
  ] as const)(
    "keeps the server close reason %s when a pull-only download retries",
    async (code, reason, expected) => {
      const { commit, pull, download, store, vault } = setup();
      const peer = session(1, [await commit("note.md", "x", 1, "remote")]);
      peer.serverCursor = 1;
      let close: () => void;
      const transport = peer.transport.bind(peer);
      peer.transport = (renew) => {
        const io = transport(renew);
        return {
          ...io,
          async connect(socket, signal) {
            await io.connect(socket, signal);
            close = () => {
              if (reason) {
                socket.receive(
                  JSON.stringify({
                    type: "session_error",
                    code: expected,
                    message: "server detail",
                  }),
                );
              }
              socket.disconnected(code, reason);
            };
          },
        };
      };
      download.mockImplementationOnce(async (_vaultId, _blobId, beforeRequest) => {
        beforeRequest!();
        close();
        beforeRequest!();
        throw new Error("Retry should have stopped before sending");
      });
      await expect(pull().pullOnlyOnce(peer)).rejects.toMatchObject({
        code: expected,
        ...(reason && { message: "server detail" }),
      });
      expect(download).toHaveBeenCalledOnce();
      expect(await store.getCursor()).toBe(0);
      expect(vault.files.has("note.md")).toBe(false);
    },
  );

  it("rejects a download retry after the same JS store is reattached", async () => {
    const { commit, pull, download, store, vault } = setup();
    const remote = await commit("note.md", "x", 1, "remote");
    const onError = vi.fn();
    const loop = await pull().openLoop(session(1, [remote]), { onError });
    download.mockImplementationOnce(async (_vaultId, _blobId, beforeRequest) => {
      beforeRequest!();
      await loop.closeStore();
      await loop.attachVault(store, "vault-1");
      expect(beforeRequest).toThrow("Sync store changed during pull.");
      beforeRequest!();
      throw new Error("Retry should have stopped before sending");
    });
    try {
      await loop.startAutoSync();
      loop.advanceCursor();
      await loop.drain();
      expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during pull."));
      expect(vault.text("note.md")).toBeNull();
      expect(await store.getCursor()).toBe(0);
    } finally {
      await loop.dispose();
    }
  });

  it("rejects an HTTP upload retry with the JS rules error after invalidation", async () => {
    const { vault, reconcile, push, uploadBlob, store, fileRules } = setup();
    await vault.writeText("note.md", "local edit");
    await reconcile();
    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    const realtime = session(0);
    const send = vi.spyOn(realtime, "commitMutations");
    const onError = vi.fn();
    const onRetryScheduled = vi.fn();
    const loop = await push().openLoop(realtime, { onError, onRetryScheduled });
    uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, beforeRequest) => {
      beforeRequest!();
      fileRules.includePdf = true;
      loop.invalidateDeviceFileRules();
      expect(beforeRequest).toThrow(DeviceFileRulesChangedError);
      beforeRequest!();
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(onRetryScheduled).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await loop.dispose();
    }
    expect(uploadBlob).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual(pending);
    expect(await store.getCursor()).toBe(0);
  });

  it("passes the JS rules error to the HTTP download retry", async () => {
    const { commit, pull, store, vault, fileRules, download } = setup();
    fileRules.includePdf = true;
    const service = pull();
    const pdf = await commit("paper.pdf", "x", 1, "remote");
    download.mockImplementationOnce(async (_vaultId, _blobId, beforeRequest) => {
      beforeRequest!();
      fileRules.includePdf = false;
      loop.invalidateDeviceFileRules();
      expect(beforeRequest).toThrow(DeviceFileRulesChangedError);
      beforeRequest!();
      throw new Error("Retry should have stopped before sending");
    });
    const onError = vi.fn();
    useTestTimers();
    const onRetryScheduled = vi.fn();
    const loop = await service.openLoop(session(1, [pdf], [pdf]), { onError, onRetryScheduled });
    try {
      await loop.startAutoSync();
      loop.advanceCursor();
      await loop.drain();
      expect(onRetryScheduled).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(vault.text("paper.pdf")).toBeNull();
      expect(await store.getCursor()).toBe(0);
      await vi.advanceTimersToNextTimerAsync();
      await loop.drain();
      expect(download).toHaveBeenCalledTimes(1);
      expect(await store.deferredFiles.get("x")).toMatchObject({ revision: 1 });
      expect(await store.getCursor()).toBe(1);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await loop.dispose();
    }
  });

  it("reads live rules after resolving a Unicode folder alias and skips unrelated lookups", async () => {
    const { commit, pull, fileRules, vault } = setup();
    fileRules.excludedFolders = ["Café"];
    const path = "cafe\u0301/note.md";
    const resolve = vi.fn(async (_path: string) => {
      fileRules.excludedFolders = [];
      return "Café/note.md";
    });
    await pull(resolve).pullOnce(
      session(2, [
        await commit(path, "a", 1, "included"),
        await commit("Other/note.md", "b", 2, "other"),
      ]),
    );
    expect(resolve.mock.calls).toEqual([[path]]);
    expect(vault.text(path)).toBe("included");
    expect(vault.text("Other/note.md")).toBe("other");
  });

  it("rejects invalid UTF-16 from storage before downloading an alias", async () => {
    const { commit, pull, store, download } = setup();
    const page = session(1, [await commit("archive/note.md", "x", 1, "remote")]);
    await expect(pull(async () => "Archive/\uD800.md").pullOnce(page)).rejects.toThrow(
      "Invalid Unicode in vault path",
    );
    expect(download).not.toHaveBeenCalled();
    expect(await store.getCursor()).toBe(0);
  });
});
