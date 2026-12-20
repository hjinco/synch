import { expect } from "bun:test";
import { it } from "../support/memory/store-test";
import { syncedEntry } from "../support/fixtures/sync";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { testPlatform } from "../support/platform";
import { createVaultAdapter, hashText } from "../support/scenarios/pull";
import { RecoveryPendingDependenciesError } from "../../src/errors";
import { createRuntimeHost } from "../../src/host/index";
import { syncPage } from "./sync-session";

// Authentication binds the ciphertext to a revision, but a server can replay it.
it("passes both authenticated revisions to the JS rollback callback", async ({ store }) => {
  const path = "Folder/note.md";
  const hash = await hashText("current");
  await store.setCursor(4);
  await store.upsertEntry(
    syncedEntry({ entryId: "note", path, revision: 5, blobId: "current", hash }),
  );
  const vault = createVaultAdapter({ [path]: "current" });
  const { rollback, errors } = await syncPage(store, vault, 5, [
    { entryId: "note", revision: 2, blobId: "old", path, text: "old" },
  ]);
  expect(errors).toEqual([]);
  expect(rollback).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      entryId: "note",
      localRevision: 5,
      remoteRevision: 2,
    }),
  );
});

it("passes pending owner IDs from the vault error back to the scheduler", async () => {
  const content = createTestContentRuntime();
  const host = createRuntimeHost(
    testPlatform(),
    content,
    {
      async openSession() {
        throw new Error("Unexpected connection");
      },
    },
    async () => {},
  );
  try {
    const error = host.vault.waiting(["owner", "other"]);
    expect(error).toBeInstanceOf(RecoveryPendingDependenciesError);
    expect(host.errorFacts(error).dependencies).toEqual(["owner", "other"]);
    expect(host.errorFacts(new Error("unrelated")).dependencies).toBeUndefined();
  } finally {
    await content.dispose();
  }
});
