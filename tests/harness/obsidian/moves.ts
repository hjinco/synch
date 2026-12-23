import { it, expect } from "bun:test";
import { path, encode, moveNote } from "./context";
import type { Context, Replica } from "./context";

export function moves({ setup, protocol, mobile, baseUrl }: Context) {
  it.runIf(mobile && protocol === "v3")(
    "resumes a declined install on mobile storage that overwrites occupied copies",
    async () => {
      const sender = await setup();
      const note = "note.md";
      const original = encode("initial");
      const updated = encode("remote");
      await sender.vault.save(note, original);
      await sender.vault.save(path, original);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

      const peer = await setup(undefined, { remote: sender.remote });
      const files = peer.vault.adapter;
      const storage = peer.vault.plugin.app.vault.adapter;
      storage.copy = async (from, to) => {
        if (!to.startsWith(".synch/replacements-v1/probes/") && (await storage.exists(to))) {
          throw new Error("Unsafe copy into an occupied path");
        }
        await storage.writeBinary(to, await storage.readBinary(from));
      };
      // Storage acknowledges the file writes but loses them before readback.
      const write = storage.writeBinary.bind(storage);
      let dropped = false;
      storage.writeBinary = async (name, bytes, options) => {
        if (name !== note && name !== path) return write(name, bytes, options);
        dropped = true;
      };
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(dropped).toBe(true);
      expect(await files.exists(note)).toBe(false);
      expect(await files.exists(path)).toBe(false);
      expect(await peer.store.getCursor()).toBe(0);
      storage.writeBinary = write;
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(await sender.store.getCursor());
      expect(await files.readBytes(note)).toEqual(original);
      expect(await files.readBytes(path)).toEqual(original);
      await peer.vault.refreshIndex([note, path]);

      await sender.vault.save(note, updated);
      await sender.vault.save(path, updated);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await files.readBytes(note)).toEqual(updated);
      expect(await files.readBytes(path)).toEqual(updated);
      await peer.vault.refreshIndex([note, path]);

      await moveNote(sender, note, "moved.md", updated);
      await sender.vault.remove(path);
      await sender.device.change({ operation: "delete", path });
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await files.exists(note)).toBe(false);
      expect(await files.exists(path)).toBe(false);
      expect(await files.readBytes("moved.md")).toEqual(updated);
      expect(await peer.store.getCursor()).toBe(await sender.store.getCursor());
    },
  );

  it.runIf(protocol === "v3").each([
    ["rename", "edit", "new"],
    ["edit", "rename", "new"],
    ["rename", "other", "new"],
    ["other", "rename", "new"],
    ["rename", "delete", "new"],
    ["delete", "rename", "new"],
    ["rename and edit", "edit", "retained"],
    ["edit", "rename and edit", "retained"],
    ["rename and edit", "edit", "new"],
    ["edit", "rename and edit", "new"],
  ])(
    "reconciles competing moves with %s arriving before %s on a %s base",
    async (first, second, history) => {
      const from = "original.md";
      const to = "folder/moved.md";
      const other = "other.md";
      const base = encode("first\nmiddle\nlast\n");
      const edited = encode("first\nmiddle\nedited\n");
      const movedEdit = encode("changed\nmiddle\nlast\n");
      const both = first === "rename and edit" || second === "rename and edit";
      const a = await setup();
      if (history === "retained") {
        // Conversion retains the exact common base for a three-way merge.
        const { seedLegacy } = await import("../legacy");
        await seedLegacy(baseUrl(), a.remote, { [from]: base });
        await a.runtime.pullOnlyOnce();
        await a.vault.save(from, base);
        await a.runtime.reconcileOnce();
      } else {
        await a.vault.save(from, base);
        expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      }
      const b = await setup(undefined, { remote: a.remote });
      await b.runtime.pullOnlyOnce();
      await b.vault.save(from, base);
      await b.runtime.reconcileOnce();
      const [[initial]] = await b.store.readEntries(["all"]);
      const change = async (replica: Replica, op: string) => {
        if (op === "delete") await replica.vault.remove(from);
        else if (op === "edit") await replica.vault.save(from, edited);
        else {
          await moveNote(replica, from, op === "other" ? other : to, base);
          if (op === "rename and edit") await replica.vault.save(to, movedEdit);
        }
        await replica.runtime.reconcileOnce();
        expect(await replica.store.listDirtyEntries()).toHaveLength(1);
      };
      await change(a, first);
      await change(b, second);
      for (const replica of [a, b]) {
        const result = await replica.runtime.syncOnce(undefined);
        expect(result.complete, String(replica.device.errors)).toBe(true);
        expect(replica.device.errors).toEqual([]);
        expect(await replica.store.listDirtyEntries()).toEqual([]);
      }
      await a.runtime.pullOnlyOnce();
      const changed = first === "edit" || second === "edit";
      const expected = both ? encode("changed\nmiddle\nedited\n") : changed ? edited : base;
      const deleted = first === "delete";
      const winner = first === "other" ? other : to;
      const fresh = await setup(undefined, { remote: a.remote });
      await fresh.runtime.pullOnlyOnce();
      if (both && history === "new") {
        // A brand new v3 file has no retained first revision. Keep both edits.
        const remoteName = first === "edit" ? from : to;
        for (const replica of [a, b, fresh]) {
          const [rows] = await replica.store.readEntries(["all"]);
          expect(rows).toHaveLength(2);
          expect(rows.find((r) => r.entryId === initial.entryId)).toMatchObject({
            localPath: remoteName,
            baseRevision: 2,
          });
          const copy = rows.find((r) => r.entryId !== initial.entryId)?.localPath;
          expect(copy).toContain(" (conflict ");
          if (!copy) throw new Error("Missing conflict copy");
          expect(await replica.vault.adapter.readBytes(copy)).toEqual(
            first === "edit" ? movedEdit : edited,
          );
          expect(await replica.vault.adapter.readBytes(remoteName)).toEqual(
            first === "edit" ? edited : movedEdit,
          );
          expect(await replica.vault.adapter.exists(first === "edit" ? to : from)).toBe(false);
          expect(await replica.store.deferredFiles.list()).toEqual([]);
        }
        expect(a.device.network.uploads.length + b.device.network.uploads.length).toBe(3);
        return;
      }
      for (const replica of [a, b]) {
        const [rows] = await replica.store.readEntries(["all"]);
        const entry = rows.find((r) => r.entryId === initial.entryId);
        expect(entry).toMatchObject({ baseRevision: changed ? 3 : 2, baseDeleted: deleted });
        expect(rows).toHaveLength(deleted ? 2 : 1);
        expect(await replica.store.deferredFiles.list()).toEqual([]);
      }
      const [visible] = await fresh.store.readEntries(["all"]);
      expect(visible).toHaveLength(1);
      const name = visible[0].localPath;
      if (!name) throw new Error("Missing live file");
      if (deleted) {
        expect(name).toContain(" (conflict ");
        expect(visible[0].entryId).not.toBe(initial.entryId);
      } else {
        expect(name).toBe(winner);
        expect(visible[0].entryId).toBe(initial.entryId);
      }
      for (const replica of [a, b, fresh]) {
        expect(await replica.vault.adapter.readBytes(name)).toEqual(expected);
        for (const old of [from, other, to]) {
          if (old !== name) expect(await replica.vault.adapter.exists(old)).toBe(false);
        }
      }
      // Only changed bytes and new conflict identities need an upload.
      expect(a.device.network.uploads.length + b.device.network.uploads.length).toBe(
        changed || deleted ? 2 : 1,
      );
    },
  );

  it.runIf(protocol === "v3").each(["rename", "create"])(
    "preserves both files at an occupied move destination when the %s arrives first",
    async (first) => {
      const source = "source.md";
      const to = "destination.md";
      const original = encode("original");
      const unrelated = encode("independent");
      const a = await setup();
      await a.vault.save(source, original);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const b = await setup(undefined, { remote: a.remote });
      await b.runtime.pullOnlyOnce();
      await b.vault.save(source, original);
      await b.runtime.reconcileOnce();
      const [[initial]] = await b.store.readEntries(["all"]);
      const [moving, creating] = first === "rename" ? [a, b] : [b, a];
      await moveNote(moving, source, to, original);
      await creating.vault.save(to, unrelated);
      await b.runtime.reconcileOnce();
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const [created] = await creating.store.readEntries(["all"]);
      const independent = created.find((row) => row.localPath === to)!;
      expect(independent.entryId).not.toBe(initial.entryId);

      // The published file keeps the destination. An unsent move can
      // return to its source, while a new file needs a conflict name.
      const movedPath = first === "rename" ? to : source;
      const createdPath =
        first === "rename" ? `destination (conflict ${independent.pendingMutationId}).md` : to;
      // The adapter updates the files before Obsidian refreshes its TFiles.
      // The post-move scan still sees the former destination size.
      const report = await b.runtime.syncOnce(undefined);
      expect(report.complete).toBe(false);
      expect(b.device.diagnostics.getSnapshot().text).toContain(
        'file_snapshot_changed path="destination.md" stage="scan" check="listing"',
      );
      expect(b.device.errors).toEqual([]);
      expect(b.device.network.uploads).toHaveLength(first === "rename" ? 1 : 0);
      const commits = b.device.network.sent
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.type === "commit_mutations")
        .flatMap((frame) => frame.mutations);
      expect(commits.map((mutation) => mutation.entryId)).toEqual(
        first === "rename" ? [independent.entryId] : [],
      );
      await a.runtime.pullOnlyOnce();
      for (const replica of [a, b]) {
        expect(await replica.vault.adapter.readBytes(movedPath)).toEqual(original);
        expect(await replica.vault.adapter.readBytes(createdPath)).toEqual(unrelated);
        if (first === "rename") expect(await replica.vault.adapter.exists(source)).toBe(false);
        expect(await replica.store.getCursor()).toBe(first === "rename" ? 3 : 2);
        expect(await replica.store.deferredFiles.list()).toEqual([]);
        expect(await replica.store.listDirtyEntries()).toEqual([]);
        const [rows] = await replica.store.readEntries(["all"]);
        expect(rows).toHaveLength(2);
        expect(rows.find((r) => r.entryId === initial.entryId)?.localPath).toBe(movedPath);
        expect(rows.find((r) => r.entryId === independent.entryId)?.localPath).toBe(createdPath);
      }
      await b.vault.refreshIndex([source, to, createdPath]);
      expect((await b.runtime.syncOnce(undefined)).complete, String(b.device.errors)).toBe(true);
      expect(await b.store.getCursor()).toBe(first === "rename" ? 3 : 2);
      expect(b.device.network.uploads).toHaveLength(first === "rename" ? 1 : 0);
    },
  );

  it.runIf(protocol === "v3")(
    "preserves local edits while replaying a rename into a re-included folder",
    async () => {
      const sender = await setup();
      const bytes = Uint8Array.of(1, 2, 3);
      const to = "Archive/moved.png";
      await sender.vault.save(path, bytes);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote: sender.remote });
      await peer.runtime.pullOnlyOnce();
      peer.device.updateFileRules({ excludedFolders: ["Archive"] });
      const adapter = sender.vault.adapter;
      await sender.vault.save(to, bytes);
      await sender.vault.remove(path);
      await sender.device.change({
        operation: "rename",
        oldPath: path,
        path: to,
        fromIncluded: true,
        file: {
          stat: await adapter.statFile(to),
          currentStat: () => adapter.statFile(to),
          readBytes: () => adapter.readBytes(to),
        },
      });
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
      const edit = Uint8Array.of(3, 2, 1);
      await peer.vault.save(path, edit);
      peer.device.updateFileRules({ excludedFolders: [] });
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await peer.vault.adapter.readBytes(path)).toEqual(edit);
      expect(await peer.vault.adapter.exists(to)).toBe(false);
      expect(await peer.store.deferredFiles.list()).toMatchObject([{ path: to, revision: 2 }]);
      await peer.vault.save(path, bytes);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.vault.adapter.readBytes(to)).toEqual(bytes);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
    },
  );
}
