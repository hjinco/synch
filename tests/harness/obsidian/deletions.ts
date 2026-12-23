import { it, expect } from "bun:test";
import { MiB, path, hash, encode } from "./context";
import type { Context } from "./context";

export function deletions({ setup, protocol, baseUrl }: Context) {
  it.runIf(protocol === "v3")(
    "applies an authenticated v2 deletion and leaves a new path owner alone",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const peer = await setup();
      const bytes = new TextEncoder().encode("original");
      await seedLegacy(
        baseUrl(),
        peer.remote,
        { [path]: bytes },
        {
          path,
          async beforeDelete() {
            await peer.runtime.pullOnlyOnce();
            expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
            expect(await peer.store.getCursor()).toBe(1);
          },
        },
      );
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
        true,
      );
      expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.store.getCursor()).toBe(2);
      const [rows] = await peer.store.readEntries(["all"]);
      expect(rows).toMatchObject([
        { baseDeleted: true, baseRevision: 2, baseBlobId: null, baseV3: { contentRef: null } },
      ]);

      // A fresh replica sees only the tombstone. Even identical bytes at
      // the same path do not establish that this device installed the file.
      const fresh = await setup(undefined, { remote: peer.remote });
      await fresh.vault.save(path, bytes);
      await fresh.runtime.pullOnlyOnce();
      expect(await fresh.vault.adapter.readBytes(path)).toEqual(bytes);
      expect(await fresh.store.readEntries(["all"])).toEqual([[]]);
      expect(await fresh.store.getCursor()).toBe(2);
    },
  );

  it.runIf(protocol === "v3").each(["v2", "v3"])(
    "replays a deletion excluded by %s before a new ID reuses the original path",
    async (version) => {
      const { seedLegacy } = await import("../legacy");
      const peer = await setup();
      const bytes = new TextEncoder().encode("original");
      const finalPath = "Archive/deleted.png";
      await seedLegacy(
        baseUrl(),
        peer.remote,
        { [path]: bytes },
        {
          path,
          finalPath,
          async beforeDelete(entryId, blobId) {
            await peer.vault.save(path, bytes);
            await peer.store.upsertEntry({
              entryId,
              path,
              revision: 1,
              blobId,
              hash: hash(bytes),
              deleted: false,
              updatedAt: 1,
              localSize: bytes.length,
            });
            await peer.store.setCursor(1);
            if (version === "v2") {
              // V2 released the remote path when saving a deferred move.
              await peer.store.deferredFiles.put([{ entryId, path: finalPath, revision: 2 }]);
              await peer.store.setCursor(2);
            }
          },
        },
      );
      peer.device.updateFileRules({ excludedFolders: ["Archive"] });
      if (version === "v3") await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.store.deferredFiles.list()).toMatchObject([
        { path: finalPath, revision: 2 },
      ]);

      const replacement = new TextEncoder().encode("replacement");
      await seedLegacy(baseUrl(), peer.remote, { [path]: replacement });
      peer.device.updateFileRules({ excludedFolders: [] });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(replacement);
      expect(await peer.store.getCursor()).toBe(3);
    },
  );

  it.runIf(protocol === "v3").each([
    ["note.md", "conflict-copy"],
    ["note.md", "prefer-remote"],
    ["photo.png", "conflict-copy"],
    ["photo.png", "prefer-remote"],
  ] as const)("resolves simultaneous edits to %s with %s", async (name, policy) => {
    const bytes = (value: number) =>
      name.endsWith(".md") ? encode(`first\nline ${value}\nlast\n`) : Uint8Array.of(255, 0, value);
    const sender = await setup();
    await sender.vault.save(name, bytes(1));
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    let peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    await peer.vault.save(name, bytes(2));
    await peer.runtime.reconcileOnce();
    expect(await peer.store.listDirtyEntries()).toHaveLength(1);
    await sender.vault.save(name, bytes(3));
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    // The policy can change after the editor queued the local version.
    peer.device.conflictPolicy = policy;
    if (name.endsWith(".png")) {
      // Lose the receipt after a real capture and restart before the
      // entry commit. A published copy must survive a policy change.
      const files = peer.vault.adapter;
      const move = files.moveVerifiedFile.bind(files);
      let captured = false;
      files.moveVerifiedFile = async (...args) => {
        if (!(await move(...args))) return false;
        captured = true;
        throw new Error("Interrupted after capture");
      };
      await peer.close();
      peer = await setup(undefined, peer);
      peer.device.conflictPolicy = policy;
      await peer.runtime.syncOnce(undefined);
      expect(captured).toBe(true);
      expect(await files.exists(name)).toBe(false);
      expect(await peer.store.getCursor()).toBe(1);
      expect(peer.device.network.uploads).toHaveLength(0);
      files.moveVerifiedFile = move;
      await peer.close();
      peer = await setup(undefined, peer);
      peer.device.conflictPolicy = "prefer-remote";
    }
    expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
      true,
    );
    expect(peer.device.errors).toEqual([]);
    expect(await peer.store.listDirtyEntries()).toEqual([]);
    const copy = policy === "conflict-copy";
    expect(peer.device.network.uploads).toHaveLength(copy ? 1 : 0);
    const fresh = await setup(undefined, { remote: peer.remote });
    await fresh.runtime.pullOnlyOnce();
    for (const replica of [peer, fresh]) {
      const [rows] = await replica.store.readEntries(["all"]);
      expect(rows).toHaveLength(copy ? 2 : 1);
      expect(await replica.vault.adapter.readBytes(name)).toEqual(bytes(3));
      if (copy) {
        const saved = rows.find((r) => r.localPath !== name)?.localPath;
        if (!saved) throw new Error("Missing conflict copy");
        expect(saved).toContain(" (conflict ");
        expect(await replica.vault.adapter.readBytes(saved)).toEqual(bytes(2));
      }
    }
  });

  it
    .runIf(protocol === "v3")
    .each(["replace", "manifest", "rename", "delete", "scheduled replacement"])(
    "rescans a watcher-late save before %s without losing its original base",
    async (operation) => {
      const source = "edit.md";
      const to = "moved.md";
      const original = encode("initial");
      const saved = encode(operation === "rename" ? "a longer save" : "edited!");
      const sender = await setup();
      await sender.vault.save(source, original);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote: sender.remote });
      await peer.runtime.pullOnlyOnce();
      await peer.vault.save(source, original);
      await peer.runtime.reconcileOnce();
      const [[base]] = await peer.store.readEntries(["all"]);
      if (operation === "rename") {
        const adapter = sender.vault.adapter;
        await sender.vault.save(to, original);
        await sender.vault.remove(source);
        await sender.device.change({
          operation: "rename",
          oldPath: source,
          path: to,
          fromIncluded: true,
          file: {
            stat: await adapter.statFile(to),
            currentStat: () => adapter.statFile(to),
            readBytes: () => adapter.readBytes(to),
          },
        });
      } else if (operation === "delete") {
        await sender.vault.remove(source);
      } else {
        await sender.vault.save(
          source,
          operation === "manifest" ? new Uint8Array(9 * MiB).fill(65) : encode("remote"),
        );
      }
      expect(
        (await sender.runtime.syncOnce(undefined)).complete,
        String(sender.device.errors),
      ).toBe(true);
      const files = peer.vault.adapter;
      // Bypass the watcher and leave the indexed timestamp unchanged.
      let edited = false;
      const save = async () => {
        edited = true;
        if (saved.length === original.length) await files.writeBinary(source, saved);
        else await peer.vault.save(source, saved);
      };
      if (operation === "rename" || operation === "delete") {
        peer.vault.duringNextMove(save);
      } else {
        const replace = files.writeTextIfUnchanged.bind(files);
        files.writeTextIfUnchanged = async (...args) => {
          await save();
          return replace(...args);
        };
      }
      if (operation === "scheduled replacement") {
        // A follow-up pull can resolve the conflict in this same sync.
        // Only the independent copy should reach the upload queue.
        expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
          true,
        );
        expect(edited).toBe(true);
        expect(peer.device.errors).toEqual([]);
        expect(peer.device.network.uploads).toHaveLength(1);
        expect(await peer.store.deferredFiles.list()).toEqual([]);
        expect(await peer.store.listDirtyEntries()).toEqual([]);
        const [rows] = await peer.store.readEntries(["all"]);
        expect(rows).toHaveLength(2);
        expect(rows.find((r) => r.entryId === base.entryId)).toMatchObject({
          localPath: source,
          baseRevision: 2,
        });
        const copy = rows.find((r) => r.entryId !== base.entryId);
        expect(copy).toMatchObject({ localHash: hash(saved), baseRevision: 1 });
        const copyPath = copy?.localPath;
        if (!copyPath) throw new Error("Missing conflict copy");
        expect(copyPath).toMatch(/^edit \(conflict .+\)\.md$/);
        const fresh = await setup(undefined, { remote: peer.remote });
        await fresh.runtime.pullOnlyOnce();
        for (const adapter of [files, fresh.vault.adapter]) {
          expect(await adapter.readBytes(source)).toEqual(encode("remote"));
          expect(await adapter.readBytes(copyPath)).toEqual(saved);
        }
        return;
      }
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(edited).toBe(true);
      expect(await files.readBytes(source)).toEqual(saved);
      expect(await files.exists(to)).toBe(false);
      expect(await peer.store.getCursor()).toBe(1);
      await peer.close();
      const resumed = await setup(undefined, peer);
      await resumed.runtime.reconcileOnce();
      const [rows] = await resumed.store.readEntries(["all"]);
      expect(rows).toMatchObject([
        {
          entryId: base.entryId,
          localPath: source,
          localHash: hash(saved),
          pendingOp: "upsert",
          pendingBaseHash: hash(original),
          pendingBaseRevision: 1,
          pendingBaseV3: base.baseV3,
        },
      ]);
      expect(resumed.device.network.uploads).toHaveLength(0);
    },
  );
}
