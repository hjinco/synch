import { Buffer } from "node:buffer";
import type { CoordinatorStorageHandle } from "../../src/server/engine";
import { SqliteCoordinatorUnitOfWork } from "../../src/server/engine/adapters/sqlite/unit-of-work";
import {
  attachObjectBatch,
  confirmObject,
  ownedPage,
  releaseRootPin,
  reserveObjectRoot,
} from "../../src/server/engine/application/blobs/v3-objects";
import { V3_UPLOAD_IDLE_MS } from "../../src/server/engine/domain/blobs/v3-objects";
import { testId } from "./uuid";

export function objectFixture(handle: CoordinatorStorageHandle, clock: { now(): number }) {
  const work = new SqliteCoordinatorUnitOfWork(handle);
  const read = (blobId: string) => work.stores.objects.read(blobId);
  const newId = () => crypto.randomUUID();
  function start(
    rootId: string,
    memberKind: "page" | "block" | null,
    expectedMembers: number,
    { expiresAt = clock.now() + V3_UPLOAD_IDLE_MS, entryId = testId("entry"), reuse = false } = {},
  ) {
    const transferId = newId();
    const rootGeneration = work.run((stores) => {
      return reserveObjectRoot(
        { stores, quota: stores.state.readSessionState()! },
        {
          transferId,
          entryId,
          rootId,
          memberKind,
          expectedMembers,
          expiresAt,
          userId: "user",
          localVaultId: testId("device"),
          mutationId: newId(),
          requestHash: Buffer.alloc(32),
          baseRevision: 1,
        },
        {
          blobId: rootId,
          kind: memberKind ? "manifest" : "block",
          sizeBytes: 64,
        },
        reuse ? "reuse" : "new",
        clock.now(),
        newId,
      );
    });
    function attach(
      parentId: string,
      children: Parameters<typeof attachObjectBatch>[1]["children"],
      batch = 0,
    ) {
      work.run((stores) => {
        const upload = stores.uploads.read(transferId)!;
        const root = stores.objects.read(rootId)!;
        const page = parentId === rootId ? null : ownedPage(stores.objects, upload, parentId);
        attachObjectBatch(
          { stores, quota: stores.state.readSessionState()! },
          { transferId, parentId, children, batch },
          clock.now(),
          newId,
          { upload, root, page },
        );
      });
    }
    function confirm(blobId: string, generation = read(blobId)!.storageGeneration) {
      return work.run((stores) =>
        confirmObject(
          stores,
          {
            transferId,
            blobId,
            generation,
            rootGeneration,
            sizeBytes: 64,
            checksum: Buffer.alloc(32),
            ioUntil: null,
          },
          clock.now(),
          { row: stores.objects.read(blobId), upload: stores.uploads.read(transferId) },
        ),
      );
    }
    function close() {
      return work.run((stores) => releaseRootPin(stores, transferId, clock.now(), "upload"));
    }
    return { attach, close, confirm, rootGeneration, transferId };
  }
  return { start, read, work };
}

export function block(blobId: string, intent: "new" | "reuse" = "new") {
  return { blobId, sizeBytes: 64, kind: "block" as const, intent };
}

export function page(blobId: string, members: number | "reuse" = 1) {
  const spec = { blobId, sizeBytes: 64, kind: "page" as const };
  return members === "reuse"
    ? { ...spec, intent: "reuse" as const }
    : { ...spec, intent: "new" as const, pageMembers: members };
}
