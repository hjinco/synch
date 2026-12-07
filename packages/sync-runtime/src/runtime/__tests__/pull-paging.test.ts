import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { hashBytes } from "../../content/content";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import type { UserVisibleSyncProgress } from "../../diagnostics/user-visible-status";
import {
  createEventGate,
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  hashText,
  pullResult,
  remotePage,
  remotePages,
  servePage,
} from "../../test-support/scenarios/pull";

describe("Pull paging", () => {
  it("round-trips the largest safe cursor through the session, Wasm and store", async ({ store }) => {
    const end = Number.MAX_SAFE_INTEGER;
    await store.setCursor(end - 1);
    const service = createPullService(store, createVaultAdapter());
    const result = await service.pullOnce({
      async listEntryStates(request) {
        expect(request.sinceCursor).toBe(end - 1);
        return { targetCursor: end, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
      },
    });
    expect(result.cursor).toBe(end);
    expect(await store.getCursor()).toBe(end);
  });

  it("rejects two revisions of one entry before either path is written", async ({ store }) => {
    const first = { ...testFile("note", "before.md"), text: "before" };
    const second = { ...first, revision: 2, path: "after.md", blobId: "second", text: "after" };
    const session = await remotePages([
      { cursor: 2, changes: [{ ...first, cursor: 1 }] },
      { cursor: 2, changes: [second] },
    ]);
    const vault = createVaultAdapter();
    const service = createPullService(store, vault, {
      blobClient: await encryptedBlobs({ [first.blobId]: first.text, [second.blobId]: second.text }),
    });

    await expect(service.pullOnce(session)).rejects.toThrow("conflicting revisions");
    expect(vault.writes).toEqual([]);
    expect(await store.getEntryById(first.entryId)).toBeNull();
    expect(await store.getCursor()).toBe(0);
  });

  it("rejects a non-finite size before JSON can erase the hint", async ({ store }) => {
    const session = await remotePage(1, [{ ...testFile("note"), text: "body" }]);
    const list = session.listEntryStates.bind(session);
    session.listEntryStates = async request => {
      const page = await list(request);
      page.entries[0].blobSize = Number.NaN;
      return page;
    };
    const vault = createVaultAdapter();
    await expect(createPullService(store, vault).pullOnce(session)).rejects.toThrow("invalid blob size");
    expect(vault.writes).toEqual([]);
    expect(await store.getCursor()).toBe(0);
  });

  it.for(["targetCursor", "updatedSeq"] as const)(
    "rejects a %s that a JavaScript number cannot hold exactly",
    async (field, { store }) => {
      const session = await remotePage(1, [{ ...testFile("note"), text: "body" }]);
      const list = session.listEntryStates.bind(session);
      session.listEntryStates = async request => {
        const page = await list(request);
        if (field === "targetCursor") page.targetCursor = 2 ** 53;
        else page.entries[0].updatedSeq = 2 ** 53;
        return page;
      };
      const vault = createVaultAdapter();
      await expect(createPullService(store, vault).pullOnce(session)).rejects.toThrow("Invalid pull data");
      expect(vault.writes).toEqual([]);
      expect(await store.getCursor()).toBe(0);
    },
  );

  it("rejects a stored cursor that a JavaScript number cannot hold exactly", async ({ store }) => {
    await store.setCursor(2 ** 53);
    const session = await remotePage(1, [{ ...testFile("note"), text: "body" }]);
    const vault = createVaultAdapter();
    await expect(createPullService(store, vault).pullOnce(session)).rejects.toThrow("Invalid pull data");
    expect(vault.writes).toEqual([]);
  });

  it("pulls paged changes, writes files, and updates the cursor", async ({ store }) => {
    const adapter = createVaultAdapter();
    const suppressionCalls: string[][] = [];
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
      eventGate: createEventGate(suppressionCalls),
      blobClient: client,
      onProgress: async (progress) => {
        progressUpdates.push(progress);
      },
      onFileSyncStarted: ({ operation, path }) => {
        fileSyncEvents.push(`started:${operation}:${path}`);
      },
      onFileSyncCompleted: ({ operation, path, revision }) => {
        fileSyncEvents.push(`completed:${operation}:${path}:${revision}`);
      },
    });

    const result = await service.pullOnce(session);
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

    expect(result).toEqual(pullResult({ cursor: 2, entriesApplied: 2, filesWritten: 2 }));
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
    expect(suppressionCalls).toEqual([["Folder/note-a.md"], ["Folder/note-b.md"]]);
  });

  it("skips downloading and writing blobs already applied from an accepted push", async ({ store }) => {
    const body = "already uploaded locally";
    const path = "Folder/already-current.md";
    const blobId = "blob-already-current";
    const hash = await hashText(body);
    await store.setCursor(7);
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-current",
        path,
        revision: 3,
        blobId,
        hash,
        localMtime: 123,
        localSize: body.length,
      }),
    );

    const adapter = createVaultAdapter({ [path]: body });
    const session = await remotePage(8, [{ entryId: "entry-current", revision: 3, blobId, path, hash }]);
    const service = createPullService(store, adapter);

    await expect(service.pullOnce(session)).resolves.toEqual(pullResult({ cursor: 8, entriesApplied: 1 }));
    expect(adapter.text(path)).toBe(body);
    expect(await store.getCursor()).toBe(8);
    expect(await store.getEntryById("entry-current")).toMatchObject({
      path,
      revision: 3,
      blobId,
      hash,
      localMtime: 123,
      localSize: body.length,
    });
  });

  it("writes binary attachments without decoding them as text first", async ({ store }) => {
    const adapter = createVaultAdapter();
    const binaryBlob = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const { session, blobClient } = await servePage(1, [
      { ...testFile("image", "Attachments/image.png"), hash: await hashBytes(binaryBlob), body: binaryBlob },
    ]);

    const service = createPullService(store, adapter, { blobClient });

    const result = await service.pullOnce(session);

    expect(result).toEqual(pullResult({ cursor: 1, entriesApplied: 1, filesWritten: 1 }));
    expect(adapter.bytes("Attachments/image.png")).toEqual(binaryBlob);
    expect((await store.getEntryById("entry-image"))?.hash).toBeTruthy();
  });
});
