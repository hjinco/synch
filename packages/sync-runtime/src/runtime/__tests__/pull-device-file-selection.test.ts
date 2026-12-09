import { pushNow } from "../../test-support/scheduler";
import { testScan, testPull, testPush } from "../../test-support/operations";
import { useTestTimers } from "../../test-support/clock/timers";
import { DEFAULT_SYNC_FILE_RULES, shouldSyncPath } from "../../rules/policy";
import { DeviceFileRulesChangedError } from "../../rules/device-file-rules-version";
import type { SyncBlobClient } from "../../remote/transfer/blob-client";
import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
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
} from "../../test-support/scenarios/pull";

function setup() {
  const store = createTestSyncStore();
  const vault = createVaultAdapter();
  const blobs: Record<string, Uint8Array> = {};
  const client = createBlobClient({ blobs });
  const download = vi.spyOn(client, "downloadBlob");
  const fileRules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Archive"], includePdf: false };
  const common = {
    getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY,
    fileRules, contentRuntime: createTestContentRuntime(),
  };
  const scan = {
    ...common, scanner: {
      listFiles: async () => [...vault.files].filter(([path]) => shouldSyncPath(path, fileRules, ".obsidian")).map(([path, bytes]) =>
        ({ path, mtime: 1, size: bytes.length, readBytes: () => vault.readBytes(path) })),
    },
  };
  const reconcile = () => testScan(scan).reconcileOnce();
  const pull = (resolvePath?: (path: string) => Promise<string>) => testPull({
    ...common, scan, resolvePath, getSyncToken: async () => createToken(), vaultAdapter: vault, blobClient: client,
  });
  async function commit(path: string, entryId: string, cursor: number, contents: string) {
    const revision = 1;
    const blobId = entryId + "-" + revision;
    blobs[blobId] = await encryptTestBlob(blobId, new TextEncoder().encode(contents));
    return createCommit({
      entryId, revision, cursor, blobId, op: "upsert",
      encryptedMetadata: await encryptRemoteMetadata({
        path, entryId, revision, blobId, deleted: false, hash: await hashText(contents),
      }),
    });
  }
  const uploadBlob = vi.fn<SyncBlobClient["uploadBlob"]>(async () => {});
  const push = () => testPush({
    ...common, getSyncToken: async () => createToken(), fileReader: vault, blobClient: { uploadBlob },
  });
  return { fileRules, pull, push, reconcile, commit, download, uploadBlob, store, vault };
}

function session(cursor: number, ...pages: ReturnType<typeof createCommit>[][]) {
  return createRealtimeSession({ pages: pages.map((commits) => ({ cursor, hasMore: false, commits })) });
}

async function expectRulesRetry(
  push: ReturnType<typeof testPush>,
  realtime: ReturnType<typeof session>,
  prepare?: (runtime: ReturnType<typeof push.openLoop>) => void,
) {
  const onError = vi.fn();
  const onRetryScheduled = vi.fn();
  const loop = push.openLoop(realtime, { onError, onRetryScheduled });
  try {
    prepare?.(loop);
    await loop.startAutoSync();
    await pushNow(loop);
    expect(onRetryScheduled).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await loop.dispose();
  }
}

describe("device file selection", () => {
  it.each(["read", "upload"])(
    "rechecks selection after %s before sending the next request",
    async (phase) => {
      const { vault, fileRules, reconcile, push, uploadBlob, store } = setup();
      fileRules.includePdf = true;
      await vault.writeText("paper.pdf", "local");
      await reconcile();
      if (phase === "read") {
        const read = vault.readBytes.bind(vault);
        vi.spyOn(vault, "readBytes").mockImplementationOnce(async (path) => {
          fileRules.includePdf = false;
          return read(path);
        });
      } else {
        uploadBlob.mockImplementationOnce(async () => { fileRules.includePdf = false; });
      }
      const realtime = session(0);
      const send = vi.spyOn(realtime, "commitMutations");
      await expectRulesRetry(push(), realtime);
      expect(uploadBlob).toHaveBeenCalledTimes(phase === "read" ? 0 : 1);
      expect(send).not.toHaveBeenCalled();
      expect(await store.listDirtyEntries()).toHaveLength(1);
      await reconcile();
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(vault.text("paper.pdf")).toBe("local");
    },
  );

  it.each(["HTTP retry", "commit"])("keeps an upload pending if the store is reattached before %s", async phase => {
    const { vault, reconcile, push, uploadBlob, store } = setup();
    await vault.writeText("note.md", "local edit");
    await reconcile();
    const pending = await store.listDirtyEntries();
    const realtime = session(0);
    const send = vi.spyOn(realtime, "commitMutations");
    const onError = vi.fn();
    const loop = push().openLoop(realtime, { onError });
    uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, beforeRequest) => {
      beforeRequest!();
      loop.detachStore();
      loop.setStore(store);
      if (phase === "HTTP retry") {
        expect(beforeRequest).toThrow("Sync store changed during push.");
        beforeRequest!();
      }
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

  it.each(["HTTP retry", "write"])("discards a download if the store is reattached before %s", async phase => {
    const { commit, pull, download, store, vault } = setup();
    const remote = await commit("note.md", "x", 1, "remote");
    const onError = vi.fn();
    const loop = pull().openLoop(session(1, [remote]), { onError });
    download.mockImplementationOnce(async (_vaultId, blobId, beforeRequest) => {
      beforeRequest!();
      loop.detachStore();
      loop.setStore(store);
      if (phase === "HTTP retry") {
        expect(beforeRequest).toThrow("Sync store changed during pull.");
        beforeRequest!();
      }
      return encryptTestBlob(blobId, new TextEncoder().encode("remote"));
    });
    try {
      await loop.startAutoSync();
      loop.advanceCursor();
      await loop.flushDebouncedPushAndWaitForInFlight();
      expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during pull."));
      expect(vault.text("note.md")).toBeNull();
      expect(await store.getCursor()).toBe(0);
    } finally {
      await loop.dispose();
    }
  });

  it.each(["HTTP retry", "commit"])("keeps an upload pending when rules change before %s", async phase => {
    const { vault, reconcile, push, uploadBlob, store, fileRules } = setup();
    await vault.writeText("note.md", "local edit");
    await reconcile();
    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    const realtime = session(0);
    const send = vi.spyOn(realtime, "commitMutations");
    await expectRulesRetry(push(), realtime, runtime => {
      uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, beforeRequest) => {
        beforeRequest!();
        fileRules.includePdf = true;
        runtime.invalidateDeviceFileRules();
        if (phase === "HTTP retry") {
          expect(beforeRequest).toThrow(DeviceFileRulesChangedError);
          beforeRequest!();
        }
      });
    });
    expect(uploadBlob).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual(pending);
    expect(await store.getCursor()).toBe(0);
  });

  it.each(["HTTP retry", "write"])("rechecks the rules during a PDF download before %s", async phase => {
    const { commit, pull, store, vault, fileRules, download } = setup();
    fileRules.includePdf = true;
    const service = pull();
    const pdf = await commit("paper.pdf", "x", 1, "remote");
    download.mockImplementationOnce(async (_vaultId, blobId, beforeRequest) => {
      beforeRequest!();
      fileRules.includePdf = false;
      loop.invalidateDeviceFileRules();
      if (phase === "HTTP retry") {
        expect(beforeRequest).toThrow(DeviceFileRulesChangedError);
        beforeRequest!();
      }
      return encryptTestBlob(blobId, new TextEncoder().encode("remote"));
    });
    const onError = vi.fn();
    useTestTimers();
    const onRetryScheduled = vi.fn();
    const loop = service.openLoop(session(1, [pdf], [pdf]), { onError, onRetryScheduled });
    try {
      await loop.startAutoSync();
      loop.advanceCursor();
      await loop.flushDebouncedPushAndWaitForInFlight();
      expect(onRetryScheduled).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(vault.text("paper.pdf")).toBeNull();
      expect(await store.getCursor()).toBe(0);
      await vi.advanceTimersToNextTimerAsync();
      await loop.flushDebouncedPushAndWaitForInFlight();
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
    const resolve = vi.fn(async () => {
      fileRules.excludedFolders = [];
      return "Café/note.md";
    });
    await pull(resolve).pullOnce(session(2, [
      await commit(path, "a", 1, "included"),
      await commit("Other/note.md", "b", 2, "other"),
    ]));
    expect(resolve.mock.calls).toEqual([[path]]);
    expect(vault.text(path)).toBe("included");
    expect(vault.text("Other/note.md")).toBe("other");
  });

  it("rejects invalid UTF-16 from storage before downloading an alias", async () => {
    const { commit, pull, store, download } = setup();
    const page = session(1, [await commit("archive/note.md", "x", 1, "remote")]);
    await expect(pull(async () => "Archive/\uD800.md").pullOnce(page)).rejects.toThrow("Invalid Unicode in vault path");
    expect(download).not.toHaveBeenCalled();
    expect(await store.getCursor()).toBe(0);
  });

  it("does not reread excluded markers on empty polls until the rules change", async () => {
    const { commit, pull, store, fileRules } = setup();
    const list = vi.spyOn(store.deferredFiles, "list");
    const service = pull();
    const pdf = await commit("paper.pdf", "x", 1, "doc");
    const onError = vi.fn();
    const loop = service.openLoop(session(1, [pdf], [], [], [pdf]), { onError });
    loop.invalidateDeviceFileRules();
    try {
      await loop.startAutoSync();
      loop.advanceCursor();
      await loop.flushDebouncedPushAndWaitForInFlight();
      loop.advanceCursor();
      await loop.flushDebouncedPushAndWaitForInFlight();
      expect(list).toHaveBeenCalledTimes(1);
      fileRules.includePdf = true;
      loop.invalidateDeviceFileRules();
      loop.advanceCursor();
      await loop.flushDebouncedPushAndWaitForInFlight();
      expect(await store.deferredFiles.list()).toEqual([]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await loop.dispose();
    }
  });
});
