import { CoordinatorEntryStore } from "../../src/server/engine/adapters/sqlite/entry-store";
import { CoordinatorEntryVersionStore } from "../../src/server/engine/adapters/sqlite/entry-version-store";
import { CoordinatorHealthStore } from "../../src/server/engine/adapters/sqlite/health-store";
import { envelope } from "./metadata-envelope";
import { restoredSessions } from "./upload-sessions";
import { Buffer } from "node:buffer";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import * as schema from "../../src/server/db/do";
import { encodeId } from "../../src/server/db/do/uuid";
import type {
  CoordinatorStorageHandle,
  CoordinatorStorageLifecycle,
} from "../../src/server/engine";
import { testId } from "./uuid";

// Start on 0009 with each runtime's real migration journal and driver.
export async function verifyV3Migration(
  handle: CoordinatorStorageHandle,
  lifecycle: CoordinatorStorageLifecycle,
) {
  const { db } = handle;
  const legacyId = testId("legacy");
  handle.exec(
    `INSERT INTO coordinator_state
		(id, vault_id, current_cursor, storage_used_bytes, storage_limit_bytes, max_file_size_bytes)
		VALUES (1, ?, 7, 45, 1000, 500)`,
    encodeId(testId("vault")),
  );
  handle.exec("INSERT INTO blobs VALUES (?, 'pending_delete', 45, 1, 2, 123)", encodeId(legacyId));
  handle.exec(
    "INSERT INTO blobs VALUES (?, 'unknown', 0, 1, 2, NULL)",
    encodeId(testId("unknown")),
  );
  handle.exec("INSERT INTO sync_access_revocations VALUES ('deleted', NULL, 123)");
  const previous = testId("v2-entry");
  const device = encodeId(testId("device"));
  const history = envelope("original name", 1);
  const current = envelope("deleted", 1);
  handle.exec(
    "INSERT INTO entries VALUES (?, 2, NULL, ?, 1, 7, 2, 'user', ?, ?)",
    encodeId(previous),
    current,
    device,
    encodeId(testId("old-mutation")),
  );
  handle.exec(
    `INSERT INTO entry_versions VALUES
		(?, ?, 1, 'upsert', ?, ?, 'before_delete', NULL, 2, 500, 'user', ?)`,
    encodeId(testId("v2-version")),
    encodeId(previous),
    encodeId(legacyId),
    history,
    device,
  );
  await lifecycle.migrate();
  await lifecycle.migrate();
  expect(db.select().from(schema.coordinatorState).get()).toMatchObject({
    currentCursor: 7,
    storageUsedBytes: 45,
    storageLimitBytes: 1000,
    usageEpoch: 0,
    entryCount: null,
    liveBlobCount: null,
  });
  const health = new CoordinatorHealthStore(handle, { count: () => 0 });
  expect(health.readHealthSnapshot(124, 0)).toMatchObject({ entryCount: 0, liveBlobCount: 0 });
  expect(handle.exec("SELECT state, kind FROM blobs WHERE state = 'unknown'").one()).toEqual({
    state: "unknown",
    kind: "whole",
  });
  expect(
    db.select().from(schema.blobs).where(eq(schema.blobs.blobId, legacyId)).get(),
  ).toMatchObject({
    blobId: legacyId,
    kind: "whole",
    state: "pending_delete",
    deleteAfter: 123,
    sizeBytes: 45,
    storageGeneration: null,
    stagedRootGeneration: null,
    ownerEntryId: null,
    cipherSha256: null,
  });

  expect(new CoordinatorEntryStore(handle).listEntryStates(0, 7, null, 10)).toMatchObject([
    {
      entryId: previous,
      revision: 2,
      encryptedMetadata: current,
      deleted: true,
      contentRef: null,
    },
  ]);
  expect(
    new CoordinatorEntryVersionStore(handle).listEntryVersions(previous, null, 124, 10),
  ).toMatchObject([
    {
      sourceRevision: 1,
      encryptedMetadata: history,
      blobId: legacyId,
      contentRef: { rootId: legacyId, rootKind: "whole" },
      rootCipherBytes: 45,
    },
  ]);

  // Past the delete deadline, a retained v2 history row still authorizes
  // restoration through the same v3 code used after a coordinator restart.
  const { commitV3, stores } = restoredSessions(handle, () => 124);
  const author = {
    vaultId: testId("vault"),
    localVaultId: testId("device"),
    userId: "user",
    sid: "old",
    authExpiresAt: 1000,
  };
  const restored = await commitV3(author, {
    mutations: [
      {
        entryId: previous,
        baseRevision: 2,
        op: "upsert",
        mutationId: testId("v3-restore"),
        versionId: testId("v2-version"),
        encryptedMetadata: envelope("restored"),
        contentRef: { rootId: legacyId, rootKind: "whole" },
      },
    ],
  });
  expect(restored.results).toMatchObject([
    { status: "accepted", revision: 3, cursor: 8, restoredFromRevision: 1 },
  ]);
  expect(stores.blobs.readBlob(legacyId)).toMatchObject({
    state: "live",
    deleteAfter: null,
    kind: "whole",
  });
  expect(stores.state.readStorageUsedBytes()).toBe(45);
  expect(health.readHealthSnapshot(124, 0)).toMatchObject({ entryCount: 1, liveBlobCount: 1 });

  const entryId = testId("entry");
  const digest = Buffer.alloc(32, 42);
  const first = testId("first");
  const second = testId("second");
  const page = testId("page");
  const block = testId("block");
  for (const [blobId, kind] of [
    [first, "manifest"],
    [second, "manifest"],
    [page, "page"],
    [block, "block"],
  ] as const) {
    db.insert(schema.blobs)
      .values({
        blobId,
        kind,
        state: "live",
        sizeBytes: 64,
        createdAt: 1,
        lastUploadedAt: 1,
        storageGeneration: crypto.randomUUID(),
        ownerEntryId: entryId,
        cipherSha256: digest,
        pageMembers: kind === "page" ? 1 : null,
      })
      .run();
  }
  const { objectMembers, blobs } = schema;
  db.insert(objectMembers)
    .values([
      { parentId: first, childId: page, declarationBatch: 0, createdHere: true },
      { parentId: second, childId: page, declarationBatch: 0, createdHere: false },
      { parentId: page, childId: block, declarationBatch: 0, createdHere: true },
    ])
    .run();
  db.delete(objectMembers).where(eq(objectMembers.parentId, first)).run();
  db.delete(blobs).where(eq(blobs.blobId, first)).run();
  expect(
    db.select().from(objectMembers).where(eq(objectMembers.parentId, second)).get(),
  ).toMatchObject({ childId: page, createdHere: false });
  expect(
    db.select().from(objectMembers).where(eq(objectMembers.parentId, page)).get(),
  ).toMatchObject({ childId: block, createdHere: true });
  expect(db.select().from(blobs).where(eq(blobs.blobId, page)).get()).toMatchObject({
    ownerEntryId: entryId,
    cipherSha256: digest,
    pageMembers: 1,
  });
  expect(() => handle.exec("DELETE FROM blobs WHERE blob_id = ?", encodeId(block))).toThrow(
    /FOREIGN KEY/i,
  );
  expect(() => handle.exec("DELETE FROM blobs WHERE blob_id = ?", encodeId(second))).toThrow(
    /FOREIGN KEY/i,
  );
  expect(health.readHealthSnapshot(124, 0)).toMatchObject({ entryCount: 1, liveBlobCount: 4 });

  const caller = { localVaultId: testId("device"), entryId, userId: "user", expiresAt: 10 };
  db.insert(schema.transfers)
    .values({
      ...caller,
      transferId: testId("lease"),
      direction: "read",
      phase: "open",
      rootId: second,
    })
    .run();
  db.insert(schema.mutationReceipts)
    .values({
      ...caller,
      mutationId: testId("mutation"),
      requestHash: digest,
      revision: 2,
      cursor: 7,
    })
    .run();
  await lifecycle.purgeVaultState();
  expect(health.readHealthSnapshot(124, 0)).toBeNull();
  for (const table of [schema.transfers, schema.mutationReceipts, objectMembers, blobs]) {
    expect(db.select().from(table).all()).toEqual([]);
  }
  expect(db.select().from(schema.syncAccessRevocations).get()?.key).toBe("deleted");
}
