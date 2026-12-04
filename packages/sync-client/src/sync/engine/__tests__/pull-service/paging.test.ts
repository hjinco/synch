import { describe, expect } from "vitest";
import { createTestSyncStore } from "../../../../test-support/memory/in-memory-sync-store";
import { it } from "../../../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import { hashBytes } from "../../../content/content";
import { InMemorySyncDiagnostics } from "../../../diagnostics/in-memory";
import type { UserVisibleSyncProgress } from "../../../runtime/user-visible-status";
import {
  createBlobClient,
  createEventGate,
  createPullService,
  createRealtimeSession,
  createVaultAdapter,
  encryptedBlobs,
  encryptTestBlob,
  hashText,
  pullResult,
  remoteCommit,
  remotePage,
  remotePages,
  servePage,
  singlePageSession,
} from "../../../../test-support/scenarios/pull";

describe("SyncPullService paging", () => {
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

  it.each(["stable", "shrinking", "duplicate", "removed", "checkpoint_failure"])(
    "counts received work across pages: %s",
    async (scenario) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter();
      const commits = await Promise.all(
        Array.from(
          { length: 5 },
          async (_, index) =>
            await remoteCommit({
              cursor: index + 1,
              entryId: `entry-${index}`,
              blobId: `blob-${index}`,
              path: `Folder/note-${index}.md`,
              text: `body-${index}`,
            }),
        ),
      );
      const blobs: Record<string, string | Uint8Array> = {};
      for (const [index, commit] of commits.entries()) {
        if (!commit.blobId) {
          throw new Error("test commit should have a blob");
        }
        blobs[commit.blobId] = await encryptTestBlob(
          commit.blobId,
          new TextEncoder().encode(`body-${index}`),
        );
      }
      const progressUpdates: UserVisibleSyncProgress[] = [];
      const session = createRealtimeSession({
        pages: [
          { cursor: 5, hasMore: true, commits: commits.slice(0, 2) },
          { cursor: 5, hasMore: true, commits: commits.slice(2, 4) },
          { cursor: 5, hasMore: false, commits: commits.slice(4) },
        ],
      });
      const listEntryStates = session.listEntryStates.bind(session);
      let pageNumber = 0;
      session.listEntryStates = async (request) => {
        const page = await listEntryStates(request);
        pageNumber += 1;
        if (scenario === "removed" && pageNumber === 3) {
          return { ...page, totalEntries: 4, entries: [] };
        }
        if (scenario === "duplicate" && pageNumber === 2) {
          // Replay a received revision; it must not be applied or counted twice.
          const first = commits[0];
          page.entries.unshift({
            entryId: first.entryId, revision: first.revision, blobId: first.blobId,
            encryptedMetadata: first.encryptedMetadata, deleted: false,
            updatedSeq: first.cursor, updatedAt: first.committedAt,
          });
        }
        return { ...page, totalEntries: scenario === "shrinking" && pageNumber > 1 ? 4 : 5 };
      };
      const client = createBlobClient({ blobs });

      const service = createPullService(store, adapter, {
        blobClient: client,
        applyWindowSize: 2,
        onProgress: async (progress) => {
          progressUpdates.push(progress);
        },
      });

      if (scenario === "checkpoint_failure") {
        const setCursor = store.setCursor.bind(store);
        let checkpoints = 0;
        store.setCursor = async (cursor) => {
          checkpoints += 1;
          if (checkpoints === 2) throw new Error("injected storage failure");
          await setCursor(cursor);
        };
        await expect(service.pullOnce(session)).rejects.toThrow();
        expect(progressUpdates[progressUpdates.length - 1].completedEntries).toBe(2);
        await store.close();
        return;
      }
      const expectedCount = scenario === "removed" ? commits.length - 1 : commits.length;
      await expect(service.pullOnce(session)).resolves.toMatchObject({
        cursor: 5,
        entriesApplied: expectedCount,
      });
      expect(progressUpdates).toContainEqual({
        direction: "pull",
        totalKnown: false,
        completedEntries: 2,
        totalEntries: 2,
      });
      expect(progressUpdates[progressUpdates.length - 1]).toEqual({
        direction: "pull",
        totalKnown: true,
        completedEntries: expectedCount,
        totalEntries: expectedCount,
      });
      for (const progress of progressUpdates) {
        expect(progress.completedEntries).toBeLessThanOrEqual(progress.totalEntries);
        if (progress.totalKnown) expect(progress.totalEntries).toBe(expectedCount);
      }
      await store.close();
    },
  );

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

  it("prepares independent blobs concurrently with the configured pool before applying them in order", async ({
    store,
  }) => {
    const adapter = createVaultAdapter();
    const blobIds = Array.from({ length: 12 }, (_, index) => `blob-${index + 1}`);
    const bodies = Object.fromEntries(blobIds.map((blobId, index) => [blobId, `body ${index + 1}`]));
    const encryptedBlobs = Object.fromEntries(
      await Promise.all(
        blobIds.map(async (blobId) => [
          blobId,
          await encryptTestBlob(blobId, new TextEncoder().encode(bodies[blobId])),
        ]),
      ),
    );
    const commits = await Promise.all(
      blobIds.map(
        async (blobId, index) =>
          await remoteCommit({
            cursor: index + 1,
            entryId: `entry-${index + 1}`,
            blobId,
            path: `Folder/note-${index + 1}.md`,
            text: bodies[blobId],
          }),
      ),
    );
    const session = singlePageSession(6, commits);
    let activeDownloads = 0;
    let maxActiveDownloads = 0;
    const downloadOrder: string[] = [];
    const waitForThirdDownload: Array<() => void> = [];
    const releaseThirdDownload = () => {
      for (const resolve of waitForThirdDownload.splice(0)) {
        resolve();
      }
    };
    const client = {
      async downloadBlob(_vaultId: string, blobId: string): Promise<Uint8Array> {
        activeDownloads += 1;
        maxActiveDownloads = Math.max(maxActiveDownloads, activeDownloads);
        downloadOrder.push(blobId);
        if (downloadOrder.length < 3) {
          await new Promise<void>((resolve) => waitForThirdDownload.push(resolve));
        } else {
          releaseThirdDownload();
        }
        activeDownloads -= 1;
        const blob = encryptedBlobs[blobId];
        if (!blob) {
          throw new Error(`missing encrypted blob for ${blobId}`);
        }
        return blob;
      },
    };

    const service = createPullService(store, adapter, { blobClient: client, prepareConcurrency: 3 });

    const result = await service.pullOnce(session);

    expect(result.filesWritten).toBe(12);
    expect(maxActiveDownloads).toBe(3);
    expect(downloadOrder.slice(0, 3)).toEqual(["blob-1", "blob-2", "blob-3"]);
    expect(blobIds.map((_, index) => adapter.text(`Folder/note-${index + 1}.md`))).toEqual(
      blobIds.map((blobId) => bodies[blobId]),
    );
  });

  it("applies independent groups before downloading the entire page", async ({ store }) => {
    const adapter = createVaultAdapter();
    const events: string[] = [];
    const bodies = Array.from({ length: 6 }, (_, index) => `body ${index + 1}`);
    const blobIds = bodies.map((_, index) => `blob-${index + 1}`);
    const encryptedBlobs = Object.fromEntries(
      await Promise.all(
        blobIds.map(async (blobId, index) => [
          blobId,
          await encryptTestBlob(blobId, new TextEncoder().encode(bodies[index])),
        ]),
      ),
    );
    const commits = await Promise.all(
      blobIds.map(
        async (blobId, index) =>
          await remoteCommit({
            cursor: index + 1,
            entryId: `entry-${index + 1}`,
            blobId,
            path: `Folder/note-${index + 1}.md`,
            text: bodies[index],
          }),
      ),
    );
    const session = singlePageSession(6, commits);
    const client = {
      async downloadBlob(_vaultId: string, blobId: string): Promise<Uint8Array> {
        events.push(`download:${blobId}`);
        const blob = encryptedBlobs[blobId];
        if (!blob) {
          throw new Error(`missing encrypted blob for ${blobId}`);
        }
        return blob;
      },
    };
    const recordingAdapter = {
      ...adapter,
      async writeText(path: string, content: string): Promise<void> {
        events.push(`write:${path}`);
        await adapter.writeText(path, content);
      },
    };

    const service = createPullService(store, recordingAdapter, { blobClient: client, prepareConcurrency: 2 });

    await expect(service.pullOnce(session)).resolves.toMatchObject({ cursor: 6, filesWritten: 6 });
    expect(events.indexOf("write:Folder/note-1.md")).toBeGreaterThan(-1);
    expect(events.indexOf("download:blob-6")).toBeGreaterThan(events.indexOf("write:Folder/note-1.md"));
    expect(blobIds.map((_, index) => adapter.text(`Folder/note-${index + 1}.md`))).toEqual(bodies);
  });
});
