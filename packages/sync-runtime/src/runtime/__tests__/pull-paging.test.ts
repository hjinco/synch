import { LocalFilesChangedError } from "../../errors";
import { syncOnce } from "./sync-session";
import { testSession } from "../../test-support/remote/realtime-session";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createDeferred } from "../../test-support/clock/deferred";
import { describe, expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { testFile } from "../../test-support/fixtures/sync";
import { hashBytes } from "../../content/content";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import type { UserVisibleSyncProgress } from "../../diagnostics/user-visible-status";
import {
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  remotePage,
  remotePages,
  servePage,
} from "../../test-support/scenarios/pull";

describe("Pull paging", () => {
  it("persists the start before downloading and reports a failed preparation once", async ({ store }) => {
    const session = await remotePage(1, [{ ...testFile("note", "note.md"), text: "body" }]);
    const page = await session.listEntryStates({ sinceCursor: 0, targetCursor: null, after: null, limit: 100 });
    page.entries[0].blobSize = 10 * 1024 ** 2;
    const started = createDeferred();
    const checkpoint = createDeferred();
    const diagnostics = Object.assign(new InMemorySyncDiagnostics("test"), {
      flush() { started.resolve(); return checkpoint.promise; },
    });
    const failure = new Error("download interrupted");
    const downloadBlob = vi.fn(async () => { throw failure; });
    const onFileSyncFailed = vi.fn();
    const contentRuntime = createTestContentRuntime({ maxBytesInFlight: 1 });
    const service = createPullService(store, createVaultAdapter(), {
      contentRuntime, diagnostics, blobClient: { downloadBlob }, onFileSyncFailed,
    });
    const pull = service.pullOnce({ listEntryStates: async () => page });
    await started.promise;
    expect(diagnostics.getSnapshot().text).toContain('stage="download" status="started"');
    expect(downloadBlob).not.toHaveBeenCalled();
    checkpoint.resolve();
    await expect(pull).rejects.toBe(failure);
    // A JS file read shares the reservation pool with the failed Wasm download.
    await contentRuntime.hashFile("probe.bin", 1, async () => new Uint8Array(1));
    expect(diagnostics.getSnapshot().text).toContain('stage="download" status="failed"');
    expect(onFileSyncFailed).toHaveBeenCalledExactlyOnceWith({
      operation: "upsert", path: "note.md", reason: "prepare_failed",
    });
  });

  it("replans local edits without reporting failure and keeps the original download error if logging fails", async ({ store }) => {
    const session = await remotePage(1, [{ ...testFile("note", "note.md"), text: "body" }]);
    const failure = new Error("download failed");
    const downloadBlob = vi.fn()
      .mockRejectedValueOnce(new LocalFilesChangedError(["note.md"]))
      .mockRejectedValueOnce(failure);
    const diagnostics = new InMemorySyncDiagnostics("test");
    const onFileSyncFailed = vi.fn();
    let failedStages = 0;
    vi.spyOn(diagnostics, "record").mockImplementation(event => {
      if (event.type === "file_transfer_stage" && event.status === "failed") {
        failedStages++;
        throw new Error("log unavailable");
      }
    });
    const service = createPullService(store, createVaultAdapter(), {
      diagnostics, blobClient: { downloadBlob }, onFileSyncFailed,
    });
    await expect(service.pullOnce(session)).rejects.toBe(failure);
    expect(failedStages).toBe(2);
    expect(onFileSyncFailed).toHaveBeenCalledExactlyOnceWith({
      operation: "upsert", path: "note.md", reason: "prepare_failed",
    });
  });

  it("round-trips the largest safe cursor through the session, Wasm and store", async ({ store }) => {
    const end = Number.MAX_SAFE_INTEGER;
    await store.setCursor(end - 1);
    const cursors: number[] = [];
    const { errors } = await syncOnce(store, createVaultAdapter(), {}, testSession({
      serverCursor: end,
      async listEntryStates(request) {
        cursors.push(request.sinceCursor);
        return { targetCursor: end, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
      },
    }));
    expect(errors).toEqual([]);
    expect(cursors[0]).toBe(end - 1);
    expect(await store.getCursor()).toBe(end);
  });

  it("preserves the original JavaScript error when a prefetched request fails", async ({ store }) => {
    const first = { ...testFile("first"), text: "body", cursor: 1 };
    const session = await remotePages([
      { cursor: 2, changes: [first] },
      { cursor: 2, changes: [{ ...testFile("second"), text: "next" }] },
    ]);
    const failure = new Error("request failed");
    const service = createPullService(store, createVaultAdapter(), {
      applyWindowSize: 1,
      blobClient: await encryptedBlobs({ [first.blobId]: first.text }),
    });
    await expect(service.pullOnce({
      async listEntryStates(request) {
        if (request.after) throw failure;
        return session.listEntryStates(request);
      },
    })).rejects.toBe(failure);
  });

  it.for([
    ["blobSize", -1, "invalid blob size"],
    ["targetCursor", 2 ** 53, "Invalid pull data"],
    ["updatedSeq", 2 ** 53, "Invalid pull data"],
  ] as const)("reports invalid %s without writing files or advancing the cursor", async ([field, value, message], { store }) => {
    const session = await remotePage(1, [{ ...testFile("note"), text: "body" }]);
    const page = await session.listEntryStates({ sinceCursor: 0, targetCursor: null, after: null, limit: 100 });
    if (field === "targetCursor") page.targetCursor = value;
    else page.entries[0][field] = value;
    const vault = createVaultAdapter();
    const { errors } = await syncOnce(store, vault, {}, {
      ...session, serverCursor: 1, listEntryStates: async () => page,
    });
    expect(errors[0]).toMatchObject({ message: expect.stringContaining(message) });
    expect(vault.writes).toEqual([]);
    expect(await store.getCursor()).toBe(0);
  });

  it("rejects a stored cursor that a JavaScript number cannot hold exactly", async ({ store }) => {
    await store.setCursor(2 ** 53);
    const session = await remotePage(1, [{ ...testFile("note"), text: "body" }]);
    const vault = createVaultAdapter();
    await expect(createPullService(store, vault).pullOnce(session)).rejects.toThrow("Invalid unsigned integer");
    expect(vault.writes).toEqual([]);
  });

  it("pulls paged changes, writes files, and updates the cursor", async ({ store }) => {
    const adapter = createVaultAdapter();
    const progressUpdates: UserVisibleSyncProgress[] = [];
    const fileSyncEvents: string[] = [];
    const session = await remotePages([
      { cursor: 1, changes: [{ ...testFile("1", "Folder/note-a.md"), text: "hello world" }] },
      { cursor: 2, changes: [{ ...testFile("2", "Folder/note-b.md"), text: "blob content" }] },
    ]);
    const client = await encryptedBlobs({ "blob-1": "hello world", "blob-2": "blob content" });

    const diagnostics = new InMemorySyncDiagnostics("test");
    const service = createPullService(store, adapter, {
      diagnostics,
      blobClient: client,
      setSyncProgress: progress => {
        if (progress?.direction === "pull") progressUpdates.push(progress);
      },
      onFileSyncStarted: ({ operation, path }) => {
        fileSyncEvents.push(`started:${operation}:${path}`);
      },
      onFileSyncCompleted: ({ operation, path, revision }) => {
        fileSyncEvents.push(`completed:${operation}:${path}:${revision}`);
      },
    });

    await service.pullOnce(session);
    const steps = diagnostics.getSnapshot().text.split("\n")
      .filter((line) => line.includes("file_transfer_stage"));
    const ids = new Set(steps.map((line) => line.match(/operationId=(\d+)/)?.[1]));
    expect(ids.size).toBe(2);
    for (const id of ids) {
      const operation = steps.filter((line) => line.includes(`operationId=${id} `));
      expect(operation.join("\n")).toContain("sizeBytes=");
      expect(operation.map((line) => line.match(/stage="(\w+)" status="(\w+)"/)?.slice(1))).toEqual(
        ["download", "decrypt", "verify", "write"].flatMap((stage) => [[stage, "started"], [stage, "completed"]]),
      );
    }

    expect(adapter.text("Folder/note-a.md")).toBe("hello world");
    expect(adapter.text("Folder/note-b.md")).toBe("blob content");
    expect(await store.getCursor()).toBe(2);
    expect((await store.getEntryById("entry-1"))?.path).toBe("Folder/note-a.md");
    expect((await store.getEntryById("entry-2"))?.blobId).toBe("blob-2");
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({
      direction: "pull",
      totalKnown: true,
      completedEntries: 2,
      totalEntries: 2,
    });
    expect(fileSyncEvents).toEqual([
      "started:upsert:Folder/note-a.md",
      "completed:upsert:Folder/note-a.md:1",
      "started:upsert:Folder/note-b.md",
      "completed:upsert:Folder/note-b.md:1",
    ]);
  });

  it("writes binary attachments without decoding them as text first", async ({ store }) => {
    const adapter = createVaultAdapter();
    const binaryBlob = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const { session, blobClient } = await servePage(1, [
      { ...testFile("image", "Attachments/image.png"), hash: await hashBytes(binaryBlob), body: binaryBlob },
    ]);

    const service = createPullService(store, adapter, { blobClient });

    await service.pullOnce(session);

    expect(await store.getCursor()).toBe(1);
    expect(adapter.bytes("Attachments/image.png")).toEqual(binaryBlob);
    expect((await store.getEntryById("entry-image"))?.hash).toBeTruthy();
  });
});
