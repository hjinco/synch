import { applyReconcileEntryUpdates } from "@synch/sync-runtime/testing";
import { it, expect } from "bun:test";
import { path, hash, encode } from "./context";
import type { Context } from "./context";

export function legacyRecovery({ setup, protocol, baseUrl }: Context) {
  it.runIf(protocol === "v3")(
    "recovers a lost v2 reply before sending a later offline save",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const old = await setup();
      const submitted = encode("submitted");
      const latest = encode("newer offline save");
      await old.vault.save(path, submitted);
      await seedLegacy(baseUrl(), old.remote, { [path]: submitted }, undefined, {
        async beforeCommit(dirty) {
          const { entryId, blobId, hash, createdAt } = dirty;
          await applyReconcileEntryUpdates(old.store, [
            {
              entryId,
              dirty,
              local: {
                entryId,
                path,
                blobId,
                hash,
                deleted: false,
                updatedAt: createdAt,
                localSize: submitted.length,
                localMtime: null,
              },
            },
          ]);
        },
      });
      const [pending] = await old.store.listDirtyEntries();
      await old.close();
      const peer = await setup(undefined, old);
      peer.device.offline = true;
      const { adapter } = peer.vault;
      await peer.vault.save(path, latest);
      await peer.device.change({
        operation: "modify",
        path,
        file: {
          stat: await adapter.statFile(path),
          currentStat: () => adapter.statFile(path),
          readBytes: () => adapter.readBytes(path),
        },
      });
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toEqual([pending]);
      peer.device.offline = false;
      for (let run = 0; run < 2; run++) {
        expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
          true,
        );
      }
      const commits = peer.device.network.sent
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.type === "commit_mutations")
        .flatMap((frame) => frame.mutations);
      expect(commits).toMatchObject([{ entryId: pending.entryId, baseRevision: 1 }]);
      expect(commits[0].mutationId).not.toBe(pending.mutationId);
      expect(commits[0].contentRef.rootKind).toBe("block");
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(latest);
      const reader = await setup(undefined, { remote: old.remote });
      await reader.runtime.pullOnlyOnce();
      expect(await reader.vault.adapter.readBytes(path)).toEqual(latest);
    },
  );

  it.runIf(protocol === "v3").each(["rename", "delete", "edit"])(
    "converts an unsent v2 %s once after restart",
    async (kind) => {
      const { seedLegacy } = await import("../legacy");
      const { createSyncCryptoContext } = await import("@synch/sync-runtime/testing/crypto");
      const old = await setup();
      const original = encode("original");
      const bytes = kind === "edit" ? encode("new bytes without a saved size") : original;
      const name = kind === "rename" ? "moved.png" : path;
      const deleted = kind === "delete";
      const op = deleted ? "delete" : "upsert";
      const entryId = crypto.randomUUID();
      const mutationId = crypto.randomUUID();
      if (!deleted) await old.vault.save(name, bytes);
      await seedLegacy(baseUrl(), old.remote, { [path]: original }, undefined, {
        replace: { entryId, revision: 0 },
        async beforeCommit(base) {
          await old.store.upsertEntry({
            entryId,
            path,
            revision: 1,
            blobId: base.blobId,
            hash: base.hash,
            deleted: false,
            updatedAt: 1,
          });
          const blobId = deleted ? null : kind === "edit" ? crypto.randomUUID() : base.blobId;
          const digest = deleted ? null : hash(bytes);
          const cipher = createSyncCryptoContext(old.remote.key);
          try {
            const encryptedMetadata = await cipher.encryptMetadata(
              { path: name, hash: digest },
              { entryId, revision: 2, op, blobId },
            );
            await applyReconcileEntryUpdates(old.store, [
              {
                entryId,
                local: {
                  entryId,
                  path: deleted ? null : name,
                  blobId,
                  hash: digest,
                  deleted,
                  updatedAt: 2,
                  localMtime: null,
                  localSize: null,
                },
                dirty: {
                  entryId,
                  op,
                  mutationId,
                  baseRevision: 1,
                  baseHash: base.hash,
                  baseBlobId: base.blobId,
                  hash: digest,
                  blobId,
                  encryptedMetadata,
                  createdAt: 2,
                },
              },
            ]);
          } finally {
            cipher.dispose();
          }
        },
      });
      await old.store.setCursor(1);
      await old.close();
      const a = await setup(undefined, old);
      if (kind === "edit") {
        expect(await a.runtime.listBlockedSyncFiles()).toEqual([]);
        await a.runtime.startScheduledSync();
        await expect.poll(() => a.store.getCursor(), { timeout: 5000 }).toBe(2);
        await a.device.disconnect();
      }
      for (let run = 0; run < 2; run++) {
        expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
      }
      const commits = a.device.network.sent
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.type === "commit_mutations")
        .flatMap((frame) => frame.mutations);
      expect(commits).toMatchObject([{ entryId, op, baseRevision: 1 }]);
      expect(commits[0].mutationId).not.toBe(mutationId);
      expect(commits[0]).not.toHaveProperty("blobId");
      if (kind !== "edit") expect(commits[0]).not.toHaveProperty("transferId");
      if (kind === "rename") expect(commits[0].contentRef.rootKind).toBe("whole");
      expect(await a.runtime.listBlockedSyncFiles()).toEqual([]);
      expect(await a.store.getCursor()).toBe(2);
      expect(await a.store.listDirtyEntries()).toEqual([]);
      const reader = await setup(undefined, { remote: a.remote });
      await reader.runtime.pullOnlyOnce();
      if (kind !== "edit") expect(await reader.vault.adapter.exists(path)).toBe(false);
      if (!deleted) expect(await reader.vault.adapter.readBytes(name)).toEqual(bytes);
    },
  );

  it.runIf(protocol === "v3")(
    "keeps the v2 base after a watcher-late save during deletion",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const peer = await setup();
      const original = encode("original");
      const saved = encode("modified");
      await seedLegacy(
        baseUrl(),
        peer.remote,
        { [path]: original },
        {
          path,
          async beforeDelete(entryId, blobId) {
            await peer.vault.save(path, original);
            await peer.store.upsertEntry({
              entryId,
              path,
              revision: 1,
              blobId,
              hash: hash(original),
              deleted: false,
              updatedAt: 1,
            });
            await peer.store.setCursor(1);
          },
        },
      );
      peer.vault.duringNextMove(() => peer.vault.adapter.writeBinary(path, saved));
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await peer.vault.adapter.readBytes(path)).toEqual(saved);
      expect(await peer.store.getCursor()).toBe(1);
      await peer.runtime.reconcileOnce();
      expect(await peer.store.readEntries(["all"])).toMatchObject([
        [
          {
            pendingOp: "upsert",
            pendingBaseRevision: 1,
            pendingBaseHash: hash(original),
            localHash: hash(saved),
            remoteRevision: 1,
          },
        ],
      ]);
    },
  );

  it.runIf(protocol === "v3")(
    "rechecks a v2 deletion in trash after upgrading without a recorded size",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const old = await setup();
      const files = old.vault.adapter;
      const bytes = new TextEncoder().encode("before upgrade");
      await seedLegacy(
        baseUrl(),
        old.remote,
        { [path]: bytes },
        {
          path,
          async beforeDelete(entryId, blobId) {
            await old.vault.save(path, bytes);
            await old.store.upsertEntry({
              entryId,
              path,
              revision: 1,
              blobId,
              hash: hash(bytes),
              deleted: false,
              updatedAt: 1,
              localSize: null,
            });
            await old.store.setCursor(1);
          },
        },
      );
      await old.close();
      const move = files.moveVerifiedFile.bind(files);
      files.moveVerifiedFile = async (...args) => {
        expect(await move(...args)).toBe(true);
        return false; // The process stopped before recording completion.
      };
      const first = await setup(undefined, old);
      await expect(first.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await files.exists(path)).toBe(false);
      expect(await first.store.getCursor()).toBe(1);
      expect(await first.store.readEntries(["all"])).toMatchObject([
        [{ baseRevision: 1, localSize: bytes.length }],
      ]);
      await first.close();
      files.moveVerifiedFile = move;
      const retry = await setup(undefined, first);
      const reads = retry.vault.reads.length;
      await retry.runtime.pullOnlyOnce();
      expect(retry.vault.reads.slice(reads)).toContainEqual({ api: "adapter", size: bytes.length });
      expect(await retry.store.getCursor()).toBe(2);
      expect(await retry.store.readEntries(["all"])).toMatchObject([
        [{ baseRevision: 2, baseDeleted: true }],
      ]);
    },
  );
}
