import { expect, vi } from "bun:test";
import { it } from "../support/memory/store-test";
import { queueNewFile } from "../support/fixtures/sync";
import { createVaultAdapter } from "../support/scenarios/pull";
import { syncOnce } from "./sync-session";
import { createPushSession } from "../support/scenarios/operations";

it("passes the cached bytes to the transaction without serializing the file", async ({ store }) => {
  const bytes = new TextEncoder().encode("body");
  await queueNewFile(store, "note", bytes);
  let uploaded: Uint8Array | undefined;
  const written: unknown[] = [];
  const transact = store.transactEntries.bind(store);
  vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      if (reads.op === "commitPush")
        written.push(...(writes?.blobs.map((blob) => blob.encryptedBytes) ?? []));
      return writes;
    }),
  );
  const session = createPushSession(async ({ entryId }) => ({ entryId, revision: 1, cursor: 1 }));
  const vault = createVaultAdapter({ "Folder/note.md": bytes });
  const { errors } = await syncOnce(store, vault, {}, session, {
    async uploadBlob(_vault, _blob, body) {
      uploaded = Object.assign(body, {
        toJSON() {
          throw new Error("Serialized file bytes");
        },
      });
    },
  });
  expect(errors).toEqual([]);
  expect(uploaded).toBeDefined();
  expect(written).toEqual([uploaded]);
  expect(written[0]).toBe(uploaded);
});
