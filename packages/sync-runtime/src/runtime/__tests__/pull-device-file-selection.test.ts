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
  async function commit(path: string, entryId: string, cursor: number, revision: number, contents: string | null) {
    const blobId = contents === null ? null : entryId + "-" + revision;
    if (blobId && contents !== null) blobs[blobId] = await encryptTestBlob(blobId, new TextEncoder().encode(contents));
    return createCommit({ entryId, revision, cursor, blobId, op: contents === null ? "delete" : "upsert",
      encryptedMetadata: await encryptRemoteMetadata({ path, entryId, revision, blobId,
        deleted: contents === null, hash: contents === null ? undefined : await hashText(contents) }),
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
  prepare?: (runtime: ReturnType<typeof push.openLoop>["schedule"]) => void,
) {
  const onError = vi.fn();
  const onRetryScheduled = vi.fn();
  const loop = push.openLoop(realtime, { onError, onRetryScheduled });
  try {
    prepare?.(loop.schedule);
    await loop.start();
    await loop.pushNow();
    expect(onRetryScheduled).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await loop.schedule.dispose();
  }
}

describe("device file selection", () => {
  it.each(["remote", "independent local file"])(
    "preserves edits at both ends of a returning rename (%s)",
    async (destination) => {
      const { commit, pull, reconcile, vault, store } = setup();
      await pull().pullOnce(session(1, [await commit("a.md", "x", 1, 1, "base")]));
      await pull().pullOnce(session(2, [await commit("Archive/a.md", "x", 2, 2, "archived")]));
      await vault.writeText("a.md", "local source edit");
      await vault.writeText("b.md", destination);
      await reconcile();
      await pull().pullOnce(session(3, [await commit("b.md", "x", 3, 3, "remote")]));
      expect(vault.text("b.md")).toBe("remote");
      const copies = vault.conflictPaths().map((path) => vault.text(path));
      const expected = destination === "remote" ? ["local source edit"] : [destination, "local source edit"];
      expect(copies.sort()).toEqual(expected.sort());
      expect(await store.listDirtyEntries()).toEqual([]);
    },
  );

  it("downloads a returning file when its matching local namesake disappears after the scan", async () => {
    const { commit, pull, reconcile, vault, store, fileRules } = setup();
    const remote = await commit("paper.pdf", "pdf", 1, 1, "remote");
    await pull().pullOnce(session(1, [remote]));
    await vault.writeText("paper.pdf", "remote");
    fileRules.includePdf = true;
    await reconcile();
    await vault.remove("paper.pdf");

    await pull().pullOnce(session(1, [], [remote]));
    expect(vault.text("paper.pdf")).toBe("remote");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.deferredFiles.list()).toEqual([]);
  });

  it("preserves a local namesake created after the inclusion scan", async () => {
    const { commit, pull, reconcile, vault, fileRules } = setup();
    const remote = await commit("paper.pdf", "pdf", 1, 1, "remote");
    await pull().pullOnce(session(1, [remote]));
    fileRules.includePdf = true;
    await reconcile();
    await vault.writeText("paper.pdf", "local only");
    await pull().pullOnce(session(1, [], [remote]));
    expect(vault.text("paper.pdf")).toBe("remote");
    const copies = vault.conflictPaths();
    expect(copies.map((path) => vault.text(path))).toEqual(["local only"]);
  });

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
    uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, _log, beforeRequest) => {
      beforeRequest!();
      loop.schedule.detachStore();
      loop.schedule.setStore(store);
      if (phase === "HTTP retry") {
        expect(beforeRequest).toThrow("Sync store changed during push.");
        beforeRequest!();
      }
    });
    try {
      await loop.start();
      await loop.pushNow();
      expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during push."));
      expect(send).not.toHaveBeenCalled();
      expect(await store.listDirtyEntries()).toEqual(pending);
      expect(await store.getCursor()).toBe(0);
    } finally {
      await loop.schedule.dispose();
    }
  });

  it.each(["HTTP retry", "write"])("discards a download if the store is reattached before %s", async phase => {
    const { commit, pull, download, store, vault } = setup();
    const remote = await commit("note.md", "x", 1, 1, "remote");
    const onError = vi.fn();
    const loop = pull().openLoop(session(1, [remote]), { onError });
    download.mockImplementationOnce(async (_vaultId, blobId, _log, beforeRequest) => {
      beforeRequest!();
      loop.schedule.detachStore();
      loop.schedule.setStore(store);
      if (phase === "HTTP retry") {
        expect(beforeRequest).toThrow("Sync store changed during pull.");
        beforeRequest!();
      }
      return encryptTestBlob(blobId, new TextEncoder().encode("remote"));
    });
    try {
      await loop.start();
      await loop.requestPull();
      expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during pull."));
      expect(vault.text("note.md")).toBeNull();
      expect(await store.getCursor()).toBe(0);
    } finally {
      await loop.schedule.dispose();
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
      uploadBlob.mockImplementationOnce(async (_vault, _id, _bytes, _log, beforeRequest) => {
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

  it("advances past excluded files without fetching their bodies, and restores only newly included files after restart", async () => {
    const { commit, pull, download, store, vault, fileRules } = setup();
    const pdf = await commit("report.PDF", "pdf", 1, 1, "pdf bytes");
    const archived = await commit("Archive/readme.md", "archive", 2, 1, "archived");
    const note = await commit("Notes/today.md", "note", 3, 1, "note");
    await pull().pullOnce(session(3, [pdf, archived, note]));
    expect(await store.getCursor()).toBe(3);
    expect(download.mock.calls.map(([, id]) => id)).toEqual(["note-1"]);
    fileRules.includePdf = true;
    const replay = session(3, [], [pdf]);
    const pages = vi.spyOn(replay, "listEntryStates");
    await pull().pullOnce(replay);
    expect(pages.mock.calls[0]?.[0].sinceCursor).toBe(3);
    expect(pages.mock.calls[1]?.[0].entryIds).toEqual(["pdf"]);
    expect(vault.text("report.PDF")).toBe("pdf bytes");
    expect(vault.text("Archive/readme.md")).toBeNull();
    expect(await store.deferredFiles.list()).toMatchObject([{ entryId: "archive" }]);
    fileRules.excludedFolders = [];
    await pull().pullOnce(session(3, [], [archived]));
    expect(vault.text("Archive/readme.md")).toBe("archived");
    expect(await store.deferredFiles.list()).toEqual([]);
    await pull().pullOnce(session(3, []));
    expect(download).toHaveBeenCalledTimes(3);
  });

  it.each(["edit", "delete"] as const)(
    "protects a local edit across an excluded remote %s",
    async (operation) => {
      const { commit, pull, reconcile, download, store, vault, fileRules } = setup();
      fileRules.includePdf = true;
      const path = "report.pdf";
      await pull().pullOnce(session(1, [await commit(path, "pdf", 1, 1, "base")]));
      fileRules.includePdf = false;
      await vault.writeText(path, "local edit");
      const remote = await commit(path, "pdf", 2, 2, operation === "delete" ? null : "remote edit");
      await reconcile();
      await pull().pullOnce(session(2, [remote]));
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(vault.text(path)).toBe("local edit");
      expect(download).toHaveBeenCalledTimes(1);
      fileRules.includePdf = true;
      await reconcile();
      expect(await store.getDirtyEntryMutation("pdf")).toMatchObject({ baseRevision: 1 });
      await pull().pullOnce(session(2, [], [remote]));
      expect(vault.text(path)).toBe(operation === "delete" ? null : "remote edit");
      expect(vault.conflictPaths().map((p) => vault.text(p))).toEqual(["local edit"]);
      expect(await store.listDirtyEntries()).toEqual([]);
    },
  );

  it.each(["upsert", "delete"] as const)("discards a queued %s on exclusion and rediscovers the local change on inclusion", async (op) => {
    const { commit, pull, push, reconcile, store, vault, fileRules, uploadBlob } = setup();
    const path = "report.pdf";
    fileRules.includePdf = true;
    await pull().pullOnce(session(1, [await commit(path, "pdf", 1, 1, "base")]));
    if (op === "delete") await vault.remove(path);
    else await vault.writeText(path, "edited");
    await reconcile();
    expect(await store.getDirtyEntryMutation("pdf")).toMatchObject({ op });
    fileRules.includePdf = false;
    await push().pushNow(session(0));
    expect(uploadBlob).not.toHaveBeenCalled();
    await reconcile();
    expect(await store.listDirtyEntries()).toEqual([]);
    fileRules.includePdf = true;
    await reconcile();
    expect(await store.getDirtyEntryMutation("pdf")).toMatchObject({ op, baseRevision: 1 });
  });

  it("keeps a never-downloaded local namesake when first including a remote file", async () => {
    const { commit, pull, store, reconcile, vault, fileRules } = setup();
    const remote = await commit("new.pdf", "pdf", 1, 1, "remote");
    await pull().pullOnce(session(1, [remote]));
    await vault.writeText("new.pdf", "my file");
    fileRules.includePdf = true;
    await reconcile();
    await pull().pullOnce(session(1, [], [remote]));
    expect(vault.text("new.pdf")).toBe("remote");
    expect(vault.conflictPaths().map((p) => vault.text(p))).toEqual(["my file"]);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("keeps the skipped revision through a failed download and rejects an older snapshot on retry", async () => {
    const { commit, pull, download, store, fileRules, vault } = setup();
    const newer = await commit("report.pdf", "pdf", 3, 3, "new");
    const older = await commit("report.pdf", "pdf", 2, 2, "stale");
    await pull().pullOnce(session(3, [newer]));
    fileRules.includePdf = true;
    download.mockRejectedValueOnce(new Error("offline"));
    await expect(pull().pullOnce(session(3, [], [newer]))).rejects.toThrow("offline");
    await pull().pullOnce(session(3, [], [older]));
    expect(vault.files.size).toBe(0);
    expect(await store.deferredFiles.list()).toMatchObject([{ revision: 3 }]);
    await pull().pullOnce(session(3, [], [newer]));
    expect(vault.text("report.pdf")).toBe("new");
  });

  it("parks edits to an included source until a remotely excluded entry comes back", async () => {
    const { commit, pull, push, reconcile, store, vault, uploadBlob } = setup();
    await pull().pullOnce(session(1, [await commit("a.md", "x", 1, 1, "base")]));
    await pull().pullOnce(session(2, [await commit("Archive/a.md", "x", 2, 2, "desktop")]));
    await vault.writeText("a.md", "phone-only edit");
    await reconcile();
    const pending = await store.getDirtyEntryMutation("x");
    expect(pending).toMatchObject({ baseRevision: 1 });
    await push().pushNow(session(0));
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(await store.getDirtyEntryMutation("x")).toEqual(pending);
    await pull().pullOnce(session(3, [await commit("b.md", "x", 3, 3, "desktop moved again")]));
    expect(vault.text("b.md")).toBe("desktop moved again");
    expect(vault.conflictPaths().map((p) => vault.text(p))).toEqual(["phone-only edit"]);
  });

  it("applies a deferred tombstone and the new owner of its path in one snapshot", async () => {
    const { commit, pull, store, vault, fileRules } = setup();
    fileRules.includePdf = true;
    await pull().pullOnce(session(1, [await commit("paper.pdf", "x", 1, 1, "original")]));
    fileRules.includePdf = false;
    const deleted = await commit("paper.pdf", "x", 2, 2, null);
    await pull().pullOnce(session(2, [deleted]));
    fileRules.includePdf = true;
    const replacement = await commit("paper.pdf", "y", 3, 1, "replacement");
    const replay = session(3, [replacement], [deleted]);
    const pages = vi.spyOn(replay, "listEntryStates");
    await pull().pullOnce(replay);
    expect(await store.getCursor()).toBe(3);
    expect(pages.mock.calls[1]?.[0]).toMatchObject({ entryIds: ["x"], targetCursor: 3 });
    expect([...vault.files.keys()]).toEqual(["paper.pdf"]);
    expect(vault.text("paper.pdf")).toBe("replacement");
    expect(await store.getEntryByPath("paper.pdf")).toMatchObject({ entryId: "y" });
  });

  it.each(["unchanged", "queued", "watcher pending"])(
    "hands a vacated included path to its new owner (%s)",
    async (edit) => {
      const { commit, pull, store, vault, fileRules, reconcile } = setup();
      const service = pull();
      await service.pullOnce(session(1, [await commit("a.md", "x", 1, 1, "base")]));
      const moved = await commit("Archive/a.md", "x", 2, 2, "moved");
      await service.pullOnce(session(2, [moved]));
      if (edit !== "unchanged") {
        await vault.writeText("a.md", "local edit");
        if (edit === "queued") await reconcile();
      }
      await service.pullOnce(session(3, [await commit("a.md", "y", 3, 1, "replacement")]));
      expect(vault.text("a.md")).toBe("replacement");
      expect(await store.getEntryByPath("a.md")).toMatchObject({ entryId: "y" });
      fileRules.excludedFolders = [];
      await service.pullOnce(session(3, [], [moved]));
      expect(vault.text("Archive/a.md")).toBe("moved");
      expect(vault.text("a.md")).toBe("replacement");
      expect(vault.conflictPaths().map((p) => vault.text(p))).toEqual(
        edit === "unchanged" ? [] : ["local edit"],
      );
    },
  );

  it("preserves edits to both files when a remote rename replaces a deferred owner", async () => {
    const { commit, pull, vault, reconcile } = setup();
    await pull().pullOnce(
      session(2, [await commit("a.md", "x", 1, 1, "a"), await commit("b.md", "y", 2, 1, "b")]),
    );
    await pull().pullOnce(session(3, [await commit("Archive/a.md", "x", 3, 2, "archived")]));
    await vault.writeText("a.md", "phone edit A");
    await vault.writeText("b.md", "phone edit B");
    await reconcile();
    await pull().pullOnce(session(4, [await commit("a.md", "y", 4, 2, "replacement")]));
    expect(vault.text("a.md")).toBe("replacement");
    const copies = vault.conflictPaths();
    expect(copies.map((p) => vault.text(p)).sort()).toEqual(["phone edit A", "phone edit B"]);
  });

  it.each(["HTTP retry", "write"])("rechecks the rules during a PDF download before %s", async phase => {
    const { commit, pull, store, vault, fileRules, download } = setup();
    fileRules.includePdf = true;
    const service = pull();
    const pdf = await commit("paper.pdf", "x", 1, 1, "remote");
    download.mockImplementationOnce(async (_vaultId, blobId, _log, beforeRequest) => {
      beforeRequest!();
      fileRules.includePdf = false;
      loop.schedule.invalidateDeviceFileRules();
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
      await loop.start();
      await loop.requestPull();
      expect(onRetryScheduled).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(vault.text("paper.pdf")).toBeNull();
      expect(await store.getCursor()).toBe(0);
      await vi.advanceTimersToNextTimerAsync();
      await loop.waitForInFlightDrain();
      expect(download).toHaveBeenCalledTimes(1);
      expect(await store.deferredFiles.get("x")).toMatchObject({ revision: 1 });
      expect(await store.getCursor()).toBe(1);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await loop.schedule.dispose();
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
      await commit(path, "a", 1, 1, "included"),
      await commit("Other/note.md", "b", 2, 1, "other"),
    ]));
    expect(resolve.mock.calls).toEqual([[path]]);
    expect(vault.text(path)).toBe("included");
    expect(vault.text("Other/note.md")).toBe("other");
  });

  it("rejects invalid UTF-16 from storage before downloading an alias", async () => {
    const { commit, pull, store, download } = setup();
    const page = session(1, [await commit("archive/note.md", "x", 1, 1, "remote")]);
    await expect(pull(async () => "Archive/\uD800.md").pullOnce(page)).rejects.toThrow("Invalid Unicode in vault path");
    expect(download).not.toHaveBeenCalled();
    expect(await store.getCursor()).toBe(0);
  });

  it("does not reread excluded markers on empty polls until the rules change", async () => {
    const { commit, pull, store, fileRules } = setup();
    const list = vi.spyOn(store.deferredFiles, "list");
    const service = pull();
    const pdf = await commit("paper.pdf", "x", 1, 1, "doc");
    const onError = vi.fn();
    const loop = service.openLoop(session(1, [pdf], [], [], [pdf]), { onError });
    loop.schedule.invalidateDeviceFileRules();
    try {
      await loop.start();
      await loop.requestPull();
      await loop.requestPull();
      expect(list).toHaveBeenCalledTimes(1);
      fileRules.includePdf = true;
      loop.schedule.invalidateDeviceFileRules();
      await loop.requestPull();
      expect(await store.deferredFiles.list()).toEqual([]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await loop.schedule.dispose();
    }
  });

  it("keeps the excluded source on a remote rename into an included folder", async () => {
    const { commit, pull, vault, fileRules } = setup();
    fileRules.excludedFolders = [];
    await pull().pullOnce(session(1, [await commit("Archive/a.md", "a", 1, 1, "original")]));
    fileRules.excludedFolders = ["Archive"];
    await vault.writeText("Archive/a.md", "private edit");
    await pull().pullOnce(session(2, [await commit("a.md", "a", 2, 2, "remote")]));
    expect(vault.text("a.md")).toBe("remote");
    expect(vault.text("Archive/a.md")).toBe("private edit");
    expect(vault.renames).toEqual([]);
  });
});
