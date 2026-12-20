import { createVault, signUp } from "@synch/sync-testkit/account";
import { startServer } from "@synch/sync-testkit/server";
import { expect, it, onTestFinished } from "bun:test";
import { seedPlugin070Store } from "../../../apps/obsidian-plugin/src/test-support/offline-vault";
import { seedLegacy } from "./legacy";
import rows from "./obsidian-0.7.0.json";
import { offlinePeer } from "./offline-peer";

// Raw Dexie entries from 0.7.0 (6cc4947d), using a public all-zero test key.
// Sync four notes once, disconnect, edit two, rename one and delete the last.
// Keep the actual pending envelopes. A current client would add dispatch markers.
const encode = (text: string) => new TextEncoder().encode(text);
const original = encode("first\nsecond\nthird\n");
const local = encode("local\nsecond\nthird\n");
const incoming = encode("remote\nsecond\nthird\n");
const note = rows.filter((row) => row.basePath === "note.md");

async function migration(entries: typeof rows, accepted?: (typeof rows)[number]) {
  const server = await startServer("self-host");
  onTestFinished(() => server.close());
  const base = server.baseUrl;
  const cookie = await signUp(base);
  const remote = { ...(await createVault(base, cookie)), key: new Uint8Array(32) };
  const files = Object.fromEntries(entries.map((row) => [row.basePath, original]));
  const recorded = Object.fromEntries(
    entries.map((row) => [row.basePath, { entryId: row.entryId, blobId: row.baseBlobId }]),
  );
  await seedLegacy(base, remote, files, undefined, { recorded });
  // Simulate the server committing this exact request before the old client
  // could save its reply. The offline database still contains the request.
  if (accepted) {
    const {
      entryId,
      localPath,
      pendingBlobId,
      pendingMutationId,
      pendingBaseRevision,
      pendingEncryptedMetadata,
    } = accepted;
    if (!localPath || !pendingBlobId) throw new Error("Expected a pending note edit");
    await seedLegacy(base, remote, { [localPath]: local }, undefined, {
      recorded: {
        [localPath]: {
          entryId,
          blobId: pendingBlobId,
          mutation: {
            mutationId: pendingMutationId,
            baseRevision: pendingBaseRevision,
            encryptedMetadata: pendingEncryptedMetadata,
          },
        },
      },
    });
  }

  const writer = await offlinePeer(base, cookie, false, remote, true);
  await writer.runtime.pullOnlyOnce();
  async function upgrade(mobile: boolean) {
    const peer = await offlinePeer(base, cookie, mobile, remote, true, async (vault) => {
      await seedPlugin070Store(vault.plugin, remote.id, entries);
      for (const row of entries) {
        if (row.localPath)
          await vault.save(row.localPath, row.localHash === row.baseHash ? original : local);
      }
    });
    expect(await peer.store.getCursor()).toBe(entries.length);
    expect<object[][]>(await peer.store.readEntries(["all"])).toEqual([entries]);
    return peer;
  }
  return { writer, upgrade, fresh: () => offlinePeer(base, cookie, false, remote, true) };
}

it.each(["desktop", "mobile"])(
  "recovers 0.7.0 offline changes over concurrent edits on %s",
  async (platform) => {
    const { writer, upgrade, fresh } = await migration(rows);
    for (const { basePath: name } of rows) {
      await writer.write(
        "modify",
        name,
        name === "merge.md" ? "first\nsecond\nremote\n" : incoming,
      );
    }
    await writer.sync();
    expect(await writer.store.getCursor()).toBe(8);

    const migrated = await upgrade(platform === "mobile");
    await migrated.sync();

    // The remote edit wins over the local delete. The other three operations
    // publish a rename, an automatic merge and a single conflict copy.
    const [after] = await migrated.store.readEntries(["all"]);
    const conflict = after.find((row) => row.localPath?.startsWith("note (conflict "))?.localPath;
    if (!conflict) throw new Error("Missing conflict copy");
    const expected = new Map([
      ["note.md", incoming],
      [conflict, local],
      ["merge.md", encode("local\nsecond\nremote\n")],
      ["renamed.md", incoming],
      ["delete.md", incoming],
    ]);
    await migrated.vault.refreshIndex(expected.keys());
    const restarted = await migrated.restart();
    await restarted.sync();
    const reader = await fresh();
    await reader.runtime.pullOnlyOnce();
    for (const peer of [restarted, reader]) {
      expect(await peer.store.getCursor()).toBe(11);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(await peer.store.deferredFiles?.list()).toEqual([]);
      expect(await peer.adapter.exists("move.md")).toBe(false);
      for (const [path, bytes] of expected)
        expect(await peer.adapter.readBytes(path)).toEqual(bytes);
    }
  },
);

it("carries an offline 0.7.0 edit across a remote rename without a history snapshot", async () => {
  const { writer, upgrade, fresh } = await migration(note);
  await writer.rename("note.md", "moved.md");
  await writer.sync();
  const migrated = await upgrade(false);
  await migrated.sync();
  const reader = await fresh();
  await reader.runtime.pullOnlyOnce();
  for (const peer of [migrated, reader]) {
    expect(await peer.store.getCursor()).toBe(3);
    expect(await peer.adapter.exists("note.md")).toBe(false);
    expect(await peer.adapter.readBytes("moved.md")).toEqual(local);
  }
});

it.each([false, true])(
  "recognizes a lost 0.7.0 reply behind a newer edit, later local save = %s",
  async (late) => {
    const { writer, upgrade, fresh } = await migration(note, note[0]);
    expect(await writer.adapter.readBytes("note.md")).toEqual(local);
    await writer.write("modify", "note.md", incoming);
    await writer.sync();
    const migrated = await upgrade(false);
    const latest = encode("later local edit\nsecond\nthird\n");
    if (late) await migrated.vault.save("note.md", latest);
    await migrated.sync();
    if (!late) expect(migrated.network.uploads).toHaveLength(0);
    const reader = await fresh();
    await reader.runtime.pullOnlyOnce();
    for (const peer of [migrated, reader]) {
      expect(await peer.store.getCursor()).toBe(late ? 4 : 3);
      expect(await peer.adapter.readBytes("note.md")).toEqual(incoming);
      const [entries] = await peer.store.readEntries(["all"]);
      expect(entries).toHaveLength(late ? 2 : 1);
      if (late) {
        const conflict = entries.find((row) =>
          row.localPath?.startsWith("note (conflict "),
        )?.localPath;
        if (!conflict) throw new Error("Missing later local edit");
        expect(await peer.adapter.readBytes(conflict)).toEqual(latest);
      }
    }
  },
);

it("preserves a 0.7.0 edit when a later deletion hides the competing save", async () => {
  const { writer, upgrade, fresh } = await migration(note);
  await writer.write("modify", "note.md", incoming);
  await writer.sync();
  await writer.vault.remove("note.md");
  await writer.device.change({ operation: "delete", path: "note.md" });
  await writer.sync();
  const migrated = await upgrade(true);
  await migrated.sync();
  const reader = await fresh();
  await reader.runtime.pullOnlyOnce();
  for (const peer of [migrated, reader]) {
    expect(await peer.store.getCursor()).toBe(4);
    expect(await peer.adapter.exists("note.md")).toBe(false);
    const [entries] = await peer.store.readEntries(["all"]);
    const paths = entries.flatMap((row) => (row.localPath ? [row.localPath] : []));
    expect(paths).toHaveLength(1);
    expect(paths[0]).toStartWith("note (conflict ");
    expect(await peer.adapter.readBytes(paths[0])).toEqual(local);
  }
});

it("defers only the ambiguous 0.7.0 edit across restarts if the first save is missing", async () => {
  const { writer, upgrade, fresh } = await migration(note);
  await writer.write("modify", "note.md", incoming);
  await writer.sync();
  // A second save keeps the original and latest versions but not the one
  // that could prove whether the pending mutation had already succeeded.
  await writer.write("modify", "note.md", "newer edit");
  await writer.sync();
  const migrated = await upgrade(false);
  await migrated.write("create", "independent.md", "independent");
  for (const open of [() => migrated, migrated.restart]) {
    const peer = await open();
    expect((await peer.runtime.syncOnce(undefined)).complete).toBe(false);
    expect(peer.device.errors).toEqual([]);
    expect(await peer.store.getCursor()).toBe(2);
    expect(await peer.store.deferredFiles?.list()).toHaveLength(1);
    expect(await peer.store.listDirtyEntries()).toHaveLength(1);
    expect(await peer.adapter.readBytes("note.md")).toEqual(local);
  }
  const reader = await fresh();
  await reader.runtime.pullOnlyOnce();
  expect(await reader.store.getCursor()).toBe(4);
  expect(await reader.adapter.readBytes("note.md")).toEqual(encode("newer edit"));
  expect(await reader.adapter.readBytes("independent.md")).toEqual(encode("independent"));
});
