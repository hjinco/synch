import { expect } from "bun:test";
import type { SyncStore } from "@synch/sync-runtime/store";
import {
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  remoteCommit,
  singlePageSession,
} from "../scenarios/pull";
import { getRemoteStateById } from "../entries";

// Both persistent hosts must be able to replay a real encrypted download
// using only the journal and the bytes left by the interrupted writer.
export async function checkInterruptedDownload(open: () => Promise<SyncStore>) {
  const path = "attachment.bin";
  const body = "original attachment";
  const vault = createVaultAdapter();
  const commit = await remoteCommit({ entryId: "entry", path, blobId: "blob", text: body });
  const session = () => singlePageSession(1, [commit]);
  const blobClient = await encryptedBlobs({ blob: body });
  const store = await open();
  try {
    await store.writeSyncConnection({
      localVaultId: await store.readLocalVaultId(),
      remoteVaultId: "vault",
      lastPulledCursor: 0,
    });
    const interrupted = {
      ...vault,
      async writeBytesIfAbsent(name: string, bytes: Uint8Array): Promise<boolean> {
        vault.files.set(name, bytes.slice(0, 4));
        throw new Error("interrupted write");
      },
    };
    await expect(
      createPullService(store, interrupted, { blobClient }).pullOnce(session()),
    ).rejects.toThrow("interrupted write");
    expect(await store.getCursor()).toBe(0);
    expect(await store.fileWriteJournal.listEntryIds()).toEqual(["entry"]);
  } finally {
    await store.close();
  }

  const reopened = await open();
  try {
    const service = createPullService(reopened, vault);
    await service.recoverPendingWrites();
    await service.recoverPendingWrites();
    expect(vault.text(path)).toBe(body);
    expect(vault.conflictPaths().map((name) => vault.text(name))).toEqual(["orig"]);
    expect(await reopened.fileWriteJournal.listEntryIds()).toEqual([]);
    expect(await reopened.getCursor()).toBe(0);
    await createPullService(reopened, vault, { blobClient }).pullOnce(session());
    expect(await reopened.getCursor()).toBe(1);
    expect(await getRemoteStateById(reopened, "entry")).toMatchObject({ path, revision: 1 });
    expect(vault.conflictPaths()).toHaveLength(1);
  } finally {
    await reopened.close();
  }
}
