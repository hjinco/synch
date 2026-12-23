import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { createPullService, servePage } from "@synch/sync-runtime/testing/integration";
import { createTestPlugin } from "../../test-support/test-plugin";
import { createDexieSyncStore } from "../dexie-store";
import { ObsidianSyncVaultAdapter } from "../vault-adapter";
import { ROOT } from "./host-files";

const path = "media.png";
const original = Uint8Array.of(0, 1, 255, 2);
const incoming = Uint8Array.of(2, 0, 254, 3, 4);
const later = Uint8Array.of(1, 2, 3, 5);

async function fixture() {
  const plugin = createTestPlugin();
  const adapter = plugin.app.vault.adapter;
  const open = async () => {
    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    const vault = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
    const run = async (revision: number, body: Uint8Array) => {
      const { session, blobClient } = await servePage(revision, [
        {
          entryId: "entry",
          revision,
          cursor: revision,
          path,
          blobId: "blob-" + revision,
          body,
        },
      ]);
      await createPullService(store, vault, { blobClient }).pullOnce(session);
    };
    const recover = () => createPullService(store, vault).recoverPendingWrites();
    return { store, vault, recover, run };
  };
  const first = await open();
  await first.store.writeSyncConnection({
    localVaultId: await first.store.readLocalVaultId(),
    remoteVaultId: "vault",
    lastPulledCursor: 0,
  });
  const replace = vi.spyOn(first.vault, "replaceAttachment");
  await first.run(1, original);
  expect(replace).not.toHaveBeenCalled();
  expect(await first.vault.readBytes(path)).toEqual(original);
  return { ...first, adapter, open, replace };
}

describe("Wasm pull through Obsidian and Dexie", () => {
  it("publishes verified bytes, keeps the source until commit and cleans both journals", async () => {
    const t = await fixture();
    const finish = t.vault.finishReplacement.bind(t.vault);
    const cleanup = vi.spyOn(t.vault, "finishReplacement").mockImplementation(async (id) => {
      expect(await t.store.getEntryById("entry")).toMatchObject({
        revision: 2,
        hash: await hashBytes(incoming),
      });
      expect(await t.vault.readBytes(ROOT + "/" + id + ".source")).toEqual(original);
      expect(await t.store.fileWriteJournal.get("entry")).toMatchObject({
        journalId: id,
        kind: "download",
        source: null,
        capturedHash: await hashBytes(original),
      });
      await finish(id);
    });
    await t.run(2, incoming);
    expect(t.replace).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await t.vault.readBytes(path)).toEqual(incoming);
    expect(await t.store.getCursor()).toBe(2);
    expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
    expect((await t.adapter.list(ROOT)).files).toEqual([]);
  });

  it("reopens both journals after failed publication and rollback without advancing the cursor", async () => {
    const t = await fixture();
    const copy = t.adapter.copy.bind(t.adapter);
    const failure = vi.spyOn(t.adapter, "copy").mockImplementation(async (from, to) => {
      if (to === path) throw new Error("disk full");
      await copy(from, to);
    });
    await expect(t.run(2, incoming)).rejects.toThrow("disk full");
    expect(await t.store.getCursor()).toBe(1);
    expect(await t.store.fileWriteJournal.listEntryIds()).toEqual(["entry"]);
    expect(await t.vault.exists(path)).toBe(false);
    failure.mockRestore();
    await t.store.close();
    const reopened = await t.open();
    const discard = vi.spyOn(reopened.vault, "discardStagedWrite");
    await reopened.recover();
    await reopened.recover();
    expect(discard).not.toHaveBeenCalled();
    expect(await reopened.vault.readBytes(path)).toEqual(original);
    expect(await reopened.store.getCursor()).toBe(1);
    expect(await reopened.store.fileWriteJournal.listEntryIds()).toEqual([]);
    await reopened.run(2, incoming);
    expect(await reopened.vault.readBytes(path)).toEqual(incoming);
    expect(await reopened.store.getCursor()).toBe(2);
  });

  it("recovers a committed replacement without undoing the user's next save", async () => {
    const t = await fixture();
    vi.spyOn(t.vault, "finishReplacement").mockRejectedValueOnce(new Error("reload"));
    await expect(t.run(2, incoming)).rejects.toThrow("reload");
    expect(await t.vault.readBytes(path)).toEqual(incoming);
    await t.vault.writeBinary(path, later);
    await t.store.close();
    const reopened = await t.open();
    await reopened.recover();
    expect(await reopened.vault.readBytes(path)).toEqual(later);
    expect(await reopened.store.fileWriteJournal.listEntryIds()).toEqual([]);
    expect((await t.adapter.list(ROOT)).files).toEqual([]);
  });

  it("replans around an editor save between the engine's last hash and the physical move", async () => {
    const t = await fixture();
    const rename = t.adapter.rename.bind(t.adapter);
    vi.spyOn(t.adapter, "rename").mockImplementationOnce(async (from, to) => {
      expect(from).toBe(path);
      await t.vault.writeBinary(path, later);
      await rename(from, to);
    });
    await t.run(2, incoming);
    const names = (await t.adapter.list("")).files;
    const files = await Promise.all(names.map((name) => t.vault.readBytes(name)));
    expect(files).toHaveLength(2);
    expect(files).toEqual(expect.arrayContaining([later, incoming]));
    expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
    expect((await t.adapter.list(ROOT)).files).toEqual([]);
  });
});
