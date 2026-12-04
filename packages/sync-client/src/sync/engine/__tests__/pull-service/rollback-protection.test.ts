import { describe, expect, it } from "vitest";
import { createTestSyncStore } from "../../../../test-support/memory/in-memory-sync-store";
import { syncedEntry } from "../../../../test-support/fixtures/sync";
import type { PullRollbackEvent } from "../../pull-entry-state-internal";
import { createPullService, createVaultAdapter, encryptedBlobs, hashText, remotePage } from "../../../../test-support/scenarios/pull";

/**
 * A malicious or compromised sync server can replay an old, genuinely
 * encrypted-and-authenticated manifest entry - the AEAD proves the ciphertext
 * was produced for that (entryId, revision, op, blobId) tuple, but proves
 * nothing about whether it's current. The client is the only party that can
 * catch this, since the check has to hold even when the server itself is the
 * one lying.
 */
describe("SyncPullService rollback protection", () => {
  const path = "Folder/note.md";
  async function deliver(
    currentBody: string,
    revision: number,
    cursor: number,
    blobId: string,
    body: string,
  ) {
    const store = createTestSyncStore();
    const currentHash = await hashText(currentBody);
    await store.setCursor(4);
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-1", path, revision: 5, blobId: "blob-current", hash: currentHash }),
    );
    const adapter = createVaultAdapter({ [path]: currentBody });
    const session = await remotePage(cursor, [{ entryId: "entry-1", revision, blobId, path, text: body }]);
    const rollbacks: Pick<PullRollbackEvent, "entryId" | "localRevision" | "remoteRevision">[] = [];
    const service = createPullService(store, adapter, {
      blobClient: await encryptedBlobs({ [blobId]: body }),
      onRollbackDetected({ entryId, localRevision, remoteRevision }) {
        rollbacks.push({ entryId, localRevision, remoteRevision });
      },
    });
    await service.pullOnce(session);
    return { rollbacks, adapter, currentHash, stored: await store.getEntryById("entry-1") };
  }

  it("rejects a manifest entry whose revision is older than what's already known locally", async () => {
    const body = "current, newer content";
    const { rollbacks, adapter, stored, currentHash } = await deliver(
      body,
      2,
      5,
      "blob-stale",
      "stale content from an old revision",
    );
    expect(rollbacks).toEqual([{ entryId: "entry-1", localRevision: 5, remoteRevision: 2 }]);
    expect(adapter.writes).not.toContain(path);
    expect(adapter.text(path)).toBe(body);
    expect(stored?.revision).toBe(5);
    expect(stored?.hash).toBe(currentHash);
  });

  it("still applies a manifest entry whose revision matches or exceeds what's known locally", async () => {
    const body = "genuinely newer content";
    const { rollbacks, adapter, stored } = await deliver("current content", 6, 6, "blob-newer", body);
    expect(rollbacks).toEqual([]);
    expect(adapter.text(path)).toBe(body);
    expect(stored?.revision).toBe(6);
  });

  it("still applies a manifest entry whose revision exactly matches what's known locally (idempotent redelivery)", async () => {
    // A full resync may redeliver the current revision verbatim.
    const { rollbacks, stored } = await deliver("current content", 5, 5, "blob-current", "current content");
    expect(rollbacks).toEqual([]);
    expect(stored?.revision).toBe(5);
  });
});
