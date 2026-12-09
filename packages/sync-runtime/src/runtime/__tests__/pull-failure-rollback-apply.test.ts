import { expect } from "vitest";
import { failEntryOp } from "../../test-support/memory/entry-ops";
import { it } from "../../test-support/memory/store-test";
import { markEntryDirty } from "../../test-support/entries";
import {
  createPullService,
  createVaultAdapter,
  hashText,
  seedPendingEdit,
  servePage,
} from "../../test-support/scenarios/pull";

it("preserves both JS errors and the blocked edit when merge rebasing and notification fail", async ({ store }) => {
  const path = "Folder/note.md";
  const local = "Title\n\nlocal line\n";
  const remote = "Remote title\n\noriginal line\n";
  const adapter = createVaultAdapter({ [path]: local });
  await seedPendingEdit(store, "Title\n\noriginal line\n", await hashText(local), { path, mutationId: "mutation-note" });
  const change = { entryId: "entry-note", revision: 3, blobId: "blob-remote", path };
  const { session, blobClient } = await servePage(3, [{ ...change, body: remote }]);
  const previous = await store.getDirtyEntryMutation(change.entryId);
  if (!previous) throw new Error("Missing pending edit");
  await markEntryDirty(store, {
    ...previous, status: "blocked", blockedReason: "file_too_large",
    blockedEncryptedSizeBytes: 1024, blockedMaxFileSizeBytes: 512,
  });
  session.maxFileSizeBytes = 512;
  const original = await store.getDirtyEntryMutation(change.entryId);
  const cause = new Error("rebase failed");
  const notificationError = new Error("notification failed");
  failEntryOp(store, "markDirty", cause);
  const service = createPullService(store, adapter, {
    blobClient,
    onFileSyncFailed: () => { throw notificationError; },
  });

  const failure = service.pullOnce(session);
  await expect(failure).rejects.toHaveProperty("cause", cause);
  await expect(failure).rejects.toHaveProperty("notificationError", notificationError);
  expect(await store.getDirtyEntryMutation(change.entryId)).toEqual(original);
  expect(adapter.text(path)).toBe("Remote title\n\nlocal line\n");
  expect(await store.textMerges.listEntryIds()).toEqual([change.entryId]);

  await service.recoverPendingWrites();
  expect(await store.getDirtyEntryMutation(change.entryId)).toMatchObject({ baseRevision: 3 });
  expect(await store.textMerges.listEntryIds()).toEqual([]);
});
