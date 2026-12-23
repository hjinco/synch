import { it, expect } from "bun:test";
import { MiB, hash, encode, moveNote } from "./context";
import type { Context, Replica } from "./context";

export function history({ setup, protocol, baseUrl }: Context) {
  async function restorePair(size = 5, omitHash = false) {
    return seedRestoreHistory(await setup(), "history.md", size, omitHash);
  }

  async function seedRestoreHistory(a: Replica, name: string, size: number, omitHash: boolean) {
    const { seedLegacy } = await import("../legacy");
    const before = encode("old text\n");
    const current = new Uint8Array(size).fill(65);
    await seedLegacy(baseUrl(), a.remote, { [name]: before }, undefined, { omitHash });
    await a.runtime.pullOnlyOnce();
    await a.vault.save(name, current);
    expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
    const versions = async (client: Replica) =>
      (await client.runtime.listEntryVersionsForPath(name, null, 25))!.versions;
    const source = (await versions(a)).find((v) => v.sourceRevision === 1)!;
    expect(source).toMatchObject({ reason: "auto", contentRef: { rootKind: "whole" } });
    return { a, name, before, current, versions, source };
  }

  function restoreRequests(client: Replica) {
    return client.device.network.sent
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.type === "commit_mutations")
      .flatMap((frame) => frame.mutations)
      .filter((item) => item.versionId);
  }

  async function deletedBatch(names: string[], large = false) {
    const a = await setup();
    const files = names.map((name, i) => ({
      name,
      bytes: large && !i ? new Uint8Array(8 * MiB + 1).fill(67) : encode(name + " contents"),
    }));
    for (const file of files) await a.vault.save(file.name, file.bytes);
    expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
    for (const file of files) await a.vault.remove(file.name);
    expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
    const page = await a.runtime.listDeletedEntries(null, 100);
    const entries = page.entries;
    if (page.hasMore)
      entries.push(...(await a.runtime.listDeletedEntries(page.nextBefore, 100)).entries);
    expect(entries).toHaveLength(names.length);
    const selected = names.map((name) => entries.find((entry) => entry.path === name)!);
    return { a, files, selected };
  }

  function restoreBatchSizes(client: Replica) {
    return client.device.network.sent
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.type === "commit_mutations" && frame.mutations[0]?.versionId)
      .map((frame) => frame.mutations.length);
  }

  it.runIf(protocol === "v3")(
    "restores a deleted batch of legacy files on a new replica using the last names",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const a = await setup();
      const name = "old.md";
      const finalPath = "moved.md";
      const bytes = encode("legacy note");
      await seedLegacy(
        baseUrl(),
        a.remote,
        { [name]: bytes },
        {
          path: name,
          finalPath,
          beforeDelete: async () => {},
        },
        { omitHash: true },
      );
      const { entries } = await a.runtime.listDeletedEntries(null, 25);
      expect(entries).toMatchObject([{ path: finalPath }]);
      expect(await a.runtime.restoreDeletedEntries(entries)).toEqual({ restored: 1, failures: [] });
      expect(await a.vault.adapter.readBytes(finalPath)).toEqual(bytes);
      expect(await a.vault.adapter.exists(name)).toBe(false);
      expect(restoreRequests(a)).toMatchObject([{ contentRef: { rootKind: "whole" } }]);
      expect(a.device.network.uploads).toHaveLength(0);
    },
  );

  it.runIf(protocol === "v3")(
    "splits a deleted batch at 100 and refuses repeated selections",
    async () => {
      const { a, selected } = await deletedBatch(
        Array.from({ length: 101 }, (_, i) => "file-" + i + ".md"),
      );
      const result = await a.runtime.restoreDeletedEntries([...selected, selected[0]]);
      expect(result.restored, JSON.stringify(result.failures)).toBe(101);
      expect(result.failures).toMatchObject([{ entryId: selected[0].entryId }]);
      expect(restoreBatchSizes(a)).toEqual([100, 1]);
      expect(new Set(restoreRequests(a).map((m) => m.mutationId)).size).toBe(101);
      expect(await a.store.getCursor()).toBe(303);
    },
  );

  it.runIf(protocol === "v3")(
    "restores a deleted batch alongside occupied and stale files",
    async () => {
      const { a, files, selected } = await deletedBatch(
        ["large.png", "note.md", "busy.md", "stale.md"],
        true,
      );
      const peer = await setup(undefined, { remote: a.remote });
      expect(await peer.runtime.restoreDeletedEntries([selected[3]])).toEqual({
        restored: 1,
        failures: [],
      });
      const local = encode("unsynced occupant");
      await a.vault.save(files[2].name, local);
      const uploads = a.device.network.uploads.length;
      const result = await a.runtime.restoreDeletedEntries(selected);
      expect(result.restored, JSON.stringify(result.failures)).toBe(2);
      expect(result.failures.map((item) => item.entryId).sort()).toEqual(
        selected
          .slice(2)
          .map((item) => item.entryId)
          .sort(),
      );
      expect(restoreBatchSizes(a)).toEqual([2]);
      expect(a.device.network.uploads).toHaveLength(uploads);
      expect(await a.vault.adapter.readBytes(files[2].name)).toEqual(local);
      await peer.runtime.pullOnlyOnce();
      for (const replica of [a, peer]) {
        for (const file of files.slice(0, 2)) {
          expect(hash(await replica.vault.adapter.readBytes(file.name))).toBe(hash(file.bytes));
        }
      }
    },
  );

  it.runIf(protocol === "v3")(
    "protects a live path not yet pulled when restoring a deleted batch",
    async () => {
      const { a, selected, files } = await deletedBatch(["reused.md", "free.md"]);
      const occupant = encode("recreated");
      await a.vault.save(files[0].name, occupant);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote: a.remote });
      expect(await peer.runtime.restoreDeletedEntries(selected)).toMatchObject({
        restored: 1,
        failures: [{ entryId: selected[0].entryId }],
      });
      expect(restoreBatchSizes(peer)).toEqual([1]);
      expect(await peer.vault.adapter.readBytes(files[0].name)).toEqual(occupant);
      expect(await peer.vault.adapter.readBytes(files[1].name)).toEqual(files[1].bytes);
    },
  );

  async function disconnectBeforeRestore(
    a: Replica,
    selected: Awaited<ReturnType<typeof deletedBatch>>["selected"],
  ) {
    const peer = await setup(undefined, { remote: a.remote });
    const result = await peer.device.network.controls.during(
      "commit",
      () => peer.runtime.restoreDeletedEntries(selected),
      () => peer.device.network.close(),
    );
    expect(result.restored).toBe(0);
    expect(result.failures).toHaveLength(selected.length);
    await peer.close();
    return peer;
  }

  it.runIf(protocol === "v3")(
    "leaves a disconnected deleted batch for explicit retry after ordinary pull",
    async () => {
      const { a, selected } = await deletedBatch(["unseen.md", "unseen2.md"]);
      const peer = await disconnectBeforeRestore(a, selected);
      const next = await setup(undefined, peer);
      await next.runtime.pullOnlyOnce();
      expect(await next.store.getCursor()).toBe(4);
      expect(restoreRequests(next)).toEqual([]);
      expect(await next.runtime.restoreDeletedEntries(selected)).toEqual({
        restored: 2,
        failures: [],
      });
      expect(restoreRequests(next)).toEqual(restoreRequests(peer));
      expect(await next.store.getCursor()).toBe(6);
    },
  );

  it.runIf(protocol === "v3")(
    "does not rebase a deleted batch when a second deletion supersedes the first",
    async () => {
      const { a, selected, files } = await deletedBatch(["again.md"]);
      const peer = await disconnectBeforeRestore(a, selected);
      expect((await a.runtime.restoreDeletedEntries(selected)).restored).toBe(1);
      await a.vault.remove(files[0].name);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const next = await setup(undefined, peer);
      await next.runtime.pullOnlyOnce();
      expect(await next.store.getCursor()).toBe(4);
      expect((await next.runtime.restoreDeletedEntries(selected)).restored).toBe(0);
      expect(restoreRequests(next)).toHaveLength(0);
      const { entries } = await next.runtime.listDeletedEntries(null, 25);
      expect(entries).toMatchObject([{ entryId: selected[0].entryId, revision: 4 }]);
      expect(await next.runtime.restoreDeletedEntries(entries)).toEqual({
        restored: 1,
        failures: [],
      });
      expect(restoreRequests(next)[0].mutationId).not.toBe(restoreRequests(peer)[0].mutationId);
      expect(await next.vault.adapter.readBytes(files[0].name)).toEqual(files[0].bytes);
    },
  );

  it.runIf(protocol === "v3")(
    "reconciles a deleted batch after interruption without a second commit",
    async () => {
      const { a, files, selected } = await deletedBatch(["one.md", "two.md"]);
      const transact = a.store.transactEntries.bind(a.store);
      let interrupted = false;
      a.store.transactEntries = async (reads, decide) => {
        if (reads.op === "commitPush" && restoreRequests(a).length) {
          interrupted = true;
          throw new Error("Interrupted batch installation");
        }
        return transact(reads, decide);
      };
      const first = await a.runtime.restoreDeletedEntries(selected);
      a.store.transactEntries = transact;
      expect(interrupted).toBe(true);
      expect(first.restored).toBe(0);
      expect(first.failures).toHaveLength(2);
      expect(restoreBatchSizes(a)).toEqual([2]);
      await a.close();
      const next = await setup(undefined, a);
      expect(await next.runtime.restoreDeletedEntries(selected)).toEqual({
        restored: 2,
        failures: [],
      });
      expect(restoreBatchSizes(next)).toEqual([]);
      expect(await next.store.getCursor()).toBe(6);
      for (const file of files)
        expect(await next.vault.adapter.readBytes(file.name)).toEqual(file.bytes);
      const [rows] = await next.store.readEntries(["all"]);
      for (const row of rows) expect(row).not.toHaveProperty("v3RestoreIntent");
    },
  );

  it.runIf(protocol === "v3")(
    "reconciles a deleted batch when another peer wins one restore during commit",
    async () => {
      const { a, selected } = await deletedBatch(["won.md", "lost.md"]);
      const peer = await setup(undefined, { remote: a.remote });
      const restore = await a.device.network.controls.during(
        "commit",
        () => a.runtime.restoreDeletedEntries(selected),
        async () => {
          expect(await peer.runtime.restoreDeletedEntries([selected[1]])).toEqual({
            restored: 1,
            failures: [],
          });
        },
      );
      expect(restore).toMatchObject({ restored: 1, failures: [{ entryId: selected[1].entryId }] });
      expect(restoreBatchSizes(a)).toEqual([2]);
      expect(await a.store.getCursor()).toBe(6);
    },
  );

  it.runIf(protocol === "v3").each([5, 8 * MiB + 1])(
    "restores retained whole and v3 versions of %i bytes without uploading content",
    async (size) => {
      const { a, name, before, current, versions, source } = await restorePair(size);
      const peer = await setup(undefined, { remote: a.remote });
      await peer.runtime.pullOnlyOnce();
      const uploads = a.device.network.uploads.length;
      await a.runtime.restoreEntryVersionForPath(name, source);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(name)).toEqual(before);
      const previous = (await versions(a)).find((v) => v.sourceRevision === 2)!;
      expect(previous).toMatchObject({
        reason: "before_restore",
        contentRef: { rootKind: size > 8 * MiB ? "manifest" : "block" },
      });
      await a.runtime.restoreEntryVersionForPath(name, previous);
      await peer.runtime.pullOnlyOnce();
      for (const replica of [a, peer]) {
        expect(hash(await replica.vault.adapter.readBytes(name))).toBe(hash(current));
        expect(await replica.store.getCursor()).toBe(4);
        expect(await replica.store.listDirtyEntries()).toEqual([]);
        const [rows] = await replica.store.readEntries(["all"]);
        expect(rows).toMatchObject([{ baseRevision: 4, baseHash: hash(current) }]);
        expect(rows[0]).not.toHaveProperty("v3RestoreIntent");
      }
      const restores = restoreRequests(a);
      expect(restores).toMatchObject(
        [source, previous].map((v, index) => ({
          op: "upsert",
          versionId: v.versionId,
          baseRevision: index + 2,
          contentRef: v.contentRef,
        })),
      );
      expect(restores[0].mutationId).not.toBe(restores[1].mutationId);
      for (const request of restores) {
        expect(request).not.toHaveProperty("transferId");
        expect(JSON.stringify(request)).not.toContain(name);
      }
      expect(a.device.network.uploads).toHaveLength(uploads);
      expect(a.device.errors).toEqual([]);
    },
  );

  it.runIf(protocol === "v3")(
    "rechecks a version selected from a v2 listing before restoring it",
    async () => {
      const { a, name, source, before } = await restorePair();
      const selected = { ...source };
      delete selected.contentRef;
      delete selected.rootCipherBytes;
      await a.runtime.restoreEntryVersionForPath(name, selected);
      expect(restoreRequests(a)).toMatchObject([
        {
          versionId: source.versionId,
          contentRef: source.contentRef,
          baseRevision: 2,
        },
      ]);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
    },
  );

  it.runIf(protocol === "v3")(
    "restores a legacy version without a digest only when its historical path is free",
    async () => {
      const { a, name, source, before, current } = await restorePair(5, true);
      const moved = "renamed.md";
      await moveNote(a, name, moved, current);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const occupant = encode("unrelated file");
      await a.vault.save(name, occupant);
      await expect(a.runtime.restoreEntryVersionForPath(moved, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toHaveLength(0);
      expect(await a.vault.adapter.readBytes(name)).toEqual(occupant);
      expect(await a.vault.adapter.readBytes(moved)).toEqual(current);
      await a.vault.remove(name);
      await a.runtime.restoreEntryVersionForPath(moved, source);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
      expect(await a.vault.adapter.exists(moved)).toBe(false);
      expect(restoreRequests(a)).toHaveLength(1);
    },
  );

  it.runIf(protocol === "v3")(
    "reuses the same restore request after restart before local installation",
    async () => {
      const { a, name, source, before } = await restorePair();
      const transact = a.store.transactEntries.bind(a.store);
      let interrupted = false;
      a.store.transactEntries = async (reads, decide) => {
        if (reads.op === "commitPush" && restoreRequests(a).length) {
          interrupted = true;
          throw new Error("Interrupted restore");
        }
        return transact(reads, decide);
      };
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      a.store.transactEntries = transact;
      expect(interrupted).toBe(true);
      expect(restoreRequests(a)).toHaveLength(1);
      await a.close();
      const next = await setup(undefined, a);
      await next.runtime.restoreEntryVersionForPath(name, source);
      expect(restoreRequests(next)).toEqual(restoreRequests(a));
      expect(await next.store.getCursor()).toBe(3);
      expect(await next.vault.adapter.readBytes(name)).toEqual(before);
      expect(next.device.network.uploads).toHaveLength(0);
    },
  );

  it.runIf(protocol === "v3")(
    "preserves version history and the installed file while the vault key is unavailable",
    async () => {
      const { a, name, source, current, before } = await restorePair();
      const rows = await a.store.readEntries(["all"]);
      a.device.key = null;
      await expect(a.runtime.previewEntryVersionForPath(name, source)).rejects.toBeDefined();
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toEqual([]);
      expect(await a.store.getCursor()).toBe(2);
      expect(await a.store.readEntries(["all"])).toEqual(rows);
      expect(await a.vault.adapter.readBytes(name)).toEqual(current);
      a.device.key = a.remote.key;
      await expect(a.runtime.previewEntryVersionForPath(name, source)).resolves.toMatchObject({
        status: "text",
        text: "old text\n",
      });
      await a.runtime.restoreEntryVersionForPath(name, source);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
      expect(restoreRequests(a)).toHaveLength(1);
    },
  );

  it.runIf(protocol === "v3")(
    "rejects foreign, missing and altered restore sources and protects local edits",
    async () => {
      const { a, name, source } = await restorePair();
      const other = await seedRestoreHistory(a, "other.md", 5, false);
      for (const invalid of [
        other.source,
        { ...source, versionId: other.source.versionId },
        { ...source, versionId: crypto.randomUUID() },
        { ...source, encryptedMetadata: other.source.encryptedMetadata },
        { ...source, rootCipherBytes: 1 },
      ]) {
        await expect(a.runtime.restoreEntryVersionForPath(name, invalid)).rejects.toBeDefined();
      }
      const edited = encode("unsynced");
      await a.vault.save(name, edited);
      await a.runtime.reconcileOnce();
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(await a.vault.adapter.readBytes(name)).toEqual(edited);
      expect(restoreRequests(a)).toEqual([]);
      expect(await a.store.getCursor()).toBe(4);
    },
  );

  it.runIf(protocol === "v3")(
    "keeps an edit made while the server is receiving a restore",
    async () => {
      const { a, name, source } = await restorePair();
      const edited = encode("edit during restore");
      await a.device.network.controls.during(
        "commit",
        async () => {
          await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
        },
        () => a.vault.save(name, edited),
      );
      expect(await a.vault.adapter.readBytes(name)).toEqual(edited);
      expect(restoreRequests(a)).toHaveLength(1);
    },
  );

  it.runIf(protocol === "v3")(
    "never rebases a stale restore onto another device's edit",
    async () => {
      const { a, name, source } = await restorePair();
      const peer = await setup(undefined, { remote: a.remote });
      await peer.runtime.pullOnlyOnce();
      const newer = encode("updated by another device");
      await peer.vault.save(name, newer);
      expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toMatchObject([{ baseRevision: 2 }]);
      await a.runtime.pullOnlyOnce();
      expect(await a.vault.adapter.readBytes(name)).toEqual(newer);
      expect(await a.store.getCursor()).toBe(3);
      expect(restoreRequests(a)).toHaveLength(1);
    },
  );

  it.runIf(protocol === "v3")(
    "replays the original receipt when a later edit hides an interrupted acknowledgement",
    async () => {
      const b = await setup();
      const name = "receipt.md";
      const submitted = encode("submitted\n");
      const current = encode("updated by another device\n");
      await b.vault.save(name, submitted);
      const transact = b.store.transactEntries.bind(b.store);
      let interrupted = false;
      b.store.transactEntries = async (reads, decide) => {
        if (
          reads.op === "commitPush" &&
          b.device.network.received.some(
            (frame) => JSON.parse(frame).results?.[0]?.status === "accepted",
          )
        ) {
          interrupted = true;
          throw new Error("Interrupted acknowledgement");
        }
        return transact(reads, decide);
      };
      const result = await b.runtime.syncOnce(undefined);
      expect(interrupted).toBe(true);
      expect(result.complete).toBe(false);
      b.store.transactEntries = transact;
      await b.close();
      const a = await setup(undefined, { remote: b.remote });
      await a.runtime.pullOnlyOnce();
      await a.vault.save(name, current);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);

      const next = await setup(undefined, b);
      expect((await next.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(
        true,
      );
      const commits = (client: Replica) =>
        client.device.network.sent
          .map((frame) => JSON.parse(frame))
          .filter((frame) => frame.type === "commit_mutations")
          .flatMap((frame) => frame.mutations);
      expect(commits(b)).toHaveLength(1);
      expect(commits(next)).toEqual(commits(b));
      expect(next.device.network.uploads).toHaveLength(0);
      expect(await next.vault.adapter.readBytes(name)).toEqual(current);
      expect(await next.store.readEntries(["all"])).toMatchObject([
        [{ baseRevision: 2, dirty: false }],
      ]);
      expect(await next.store.getCursor()).toBe(2);
      expect(await next.store.deferredFiles.list()).toEqual([]);
    },
  );

  it.runIf(protocol === "v3").each([1, 2])(
    "recovers a rejected upload after %i remote edits and a late local save",
    async (count) => {
      const { seedLegacy } = await import("../legacy");
      const a = await setup();
      const name = "concurrent.md";
      const original = encode("first\nmiddle\nlast\n");
      await seedLegacy(baseUrl(), a.remote, { [name]: original });
      const b = await setup(undefined, { remote: a.remote });
      for (const client of [a, b]) {
        await client.runtime.pullOnlyOnce();
        await client.vault.save(name, original);
        await client.runtime.reconcileOnce();
      }
      await b.vault.save(name, encode("first\nmiddle\nmine\n"));
      const result = await b.device.network.controls.during(
        "commit",
        () => b.runtime.syncOnce(undefined),
        async () => {
          for (let revision = 1; revision <= count; revision++) {
            await a.vault.save(name, encode(`remote ${revision}\nmiddle\nlast\n`));
            expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
          }
          // Same length and mtime, no watcher event before the rejection.
          await b.vault.save(name, encode("first\nmiddle\nlate\n"), true);
        },
      );
      expect(b.device.errors.map(String)).toEqual([]);
      expect(result.complete).toBe(true);
      const replies = b.device.network.received.flatMap((frame) => JSON.parse(frame).results ?? []);
      expect(replies).toMatchObject([
        { status: "rejected", code: "stale_revision" },
        { status: "accepted", revision: count + 2 },
      ]);
      expect(replies[0].mutationId).not.toBe(replies[1].mutationId);
      expect(b.device.network.uploads).toHaveLength(2);
      await a.runtime.pullOnlyOnce();
      const merged = encode(`remote ${count}\nmiddle\nlate\n`);
      for (const client of [a, b]) {
        expect(await client.vault.adapter.readBytes(name)).toEqual(merged);
        const [rows] = await client.store.readEntries(["all"]);
        expect(rows).toMatchObject([
          { baseRevision: count + 2, baseHash: hash(merged), dirty: false },
        ]);
        expect(await client.store.deferredFiles.list()).toEqual([]);
      }
    },
  );

  it.runIf(protocol === "v3")(
    "merges against a retained whole base after a constrained restart",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const sender = await setup();
      const name = "merge.md";
      const encode = (s: string) => new TextEncoder().encode(s);
      // Size the note so the initial pull fits in 8 MiB while linear-space 3-way merge defers until restart.
      const middle = "two\n".repeat(60_000);
      const base = encode(`one\n${middle}three\n`);
      const mine = encode(`mine\n${middle}three\n`);
      const theirs = encode(`one\n${middle}theirs\n`);
      await seedLegacy(baseUrl(), sender.remote, { [name]: base });
      const peer = await setup(8 * MiB, { remote: sender.remote });
      for (const client of [sender, peer]) {
        await client.runtime.syncOnce(undefined);
        await client.vault.save(name, client === sender ? theirs : mine);
        await client.runtime.reconcileOnce();
      }
      await sender.runtime.syncOnce(undefined);
      await peer.runtime.syncOnce(undefined);
      const [pending] = await peer.store.readEntries(["all"]);
      expect(pending).toMatchObject([
        { dirty: true, baseRevision: 1, baseHash: hash(base), localHash: hash(mine) },
      ]);
      await peer.close();
      const next = await setup(undefined, peer);
      await next.runtime.syncOnce(undefined);
      const [rows] = await next.store.readEntries(["all"]);
      expect(rows).toMatchObject([{ localHash: hash(encode(`mine\n${middle}theirs\n`)) }]);
    },
  );
}
