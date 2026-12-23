import { createVault, signUp, signUpSession } from "@synch/sync-testkit/account";
import { createSyncCryptoContext } from "@synch/sync-runtime/testing/crypto";
import { startUpgradeServer } from "@synch/sync-testkit/server";
import { expect, it, onTestFinished } from "bun:test";
import { cli } from "../../harness/clients/cli";
import { seedLegacy } from "../../harness/legacy";
import { offlinePeer } from "../../harness/clients/offline-peer";
import { digest } from "../../harness/wasm";

const encode = (text: string) => new TextEncoder().encode(text);

it.each(["refused write", "snapshot growth"])(
  "protects the remote settings owner on first sync after %s",
  async (fault) => {
    const server = await startUpgradeServer();
    onTestFinished(() => server.close());
    const cookie = await signUp(server.baseUrl);
    const remote = await createVault(server.baseUrl, cookie);
    const path = ".obsidian/app.json";
    const settings = encode('{"id":1}');
    await seedLegacy(server.baseUrl, remote, { [path]: settings });
    await server.upgrade();
    const peer = await offlinePeer(server.baseUrl, cookie, true, remote, true);
    peer.device.updateConfigRules({ enabled: true, mainSettings: true });
    await peer.adapter.mkdir(".obsidian");
    await peer.vault.save(path, encode("device defaults"));
    await peer.runtime.reconcileOnce();
    const [drafts] = await peer.store.readEntries(["all"]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.pendingMutationId).toBeTruthy();
    expect(drafts[0]).toMatchObject({ queuedV2MutationId: drafts[0]!.pendingMutationId });
    const { writeTextIfUnchanged, getFileSize } = peer.adapter;
    let interrupted = false;
    if (fault === "refused write") {
      peer.adapter.writeTextIfUnchanged = async () => {
        interrupted = true;
        return false;
      };
    } else {
      peer.adapter.getFileSize = async (name) => {
        const size = await getFileSize.call(peer.adapter, name);
        if (name !== path) return size;
        // The live file is already larger by the time the bounded read starts.
        interrupted = true;
        return size - 1;
      };
    }
    await peer.runtime.syncOnce(undefined);
    Object.assign(peer.adapter, { writeTextIfUnchanged, getFileSize });
    expect(interrupted).toBe(true);
    expect(peer.device.errors).toEqual([]);
    expect(peer.network.uploads).toHaveLength(0);
    expect(await peer.adapter.readBytes(path)).toEqual(encode("device defaults"));
    expect(await peer.store.getCursor()).toBe(0);
    await peer.sync();
    expect(await peer.adapter.readBytes(path)).toEqual(settings);
    expect(peer.network.uploads).toHaveLength(0);
    expect(await peer.store.getCursor()).toBe(1);
  },
);

it.each([
  ["unknown", "v3"],
  ["v3", "v3"],
])("reconciles offline creates, saves and deletes from %s to %s on v3", async (before, after) => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const cookie = await signUp(server.baseUrl);
  const remote = await createVault(server.baseUrl, cookie);
  const peer = await offlinePeer(server.baseUrl, cookie, true, remote, true);
  if (before === "v3") await server.upgrade();
  if (before !== "unknown") await peer.runtime.pullOnlyOnce();
  const local = await peer.restart();
  await local.disconnect();
  await local.write("create", "note.md", "draft");
  await local.write("create", "temporary.md", "discard");
  await peer.vault.save("scan.md", encode("scan"));
  await local.runtime.reconcileOnce();
  const [initial] = await local.store.readEntries(["all"]);
  expect(initial).toHaveLength(3);
  expect(initial.every((row) => !!row.pendingV3 === (before === "v3"))).toBe(true);
  await local.write("modify", "note.md", "latest");
  await peer.vault.remove("temporary.md");
  await local.device.change({ operation: "delete", path: "temporary.md" });
  await peer.vault.save("scan.md", encode("changed on disk"));
  await local.runtime.reconcileOnce();
  const [rows] = await local.store.readEntries(["all"]);
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.localPath === "note.md")?.pendingHash).toBe(
    digest(encode("latest")),
  );
  expect(rows.find((row) => row.localPath === "scan.md")?.pendingHash).toBe(
    digest(encode("changed on disk")),
  );
  await local.expectOffline();
  if (before !== after && after === "v3") await server.upgrade();
  const next = await peer.restart();
  await next.sync();
  await next.sync();
  expect(await next.store.getCursor()).toBe(2);
  const receiver = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await receiver.runtime.pullOnlyOnce();
  expect(await receiver.adapter.readBytes("note.md")).toEqual(encode("latest"));
  expect(await receiver.adapter.readBytes("scan.md")).toEqual(encode("changed on disk"));
  expect(await receiver.adapter.exists("temporary.md")).toBe(false);
});

it("uses the last confirmed v3 on CLI scans across process restarts", async () => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  await server.upgrade();
  const native = await cli(server.baseUrl, session.bearer, remote.id, true);
  expect(await native.pull()).toBe(0);
  await native.write("note.md", "draft");
  await native.write("temporary.md", "discard");
  const first = await native.offlineScan();
  expect(first.upgrade.entries).toHaveLength(2);
  for (const entry of first.upgrade.entries) expect(entry).toMatchObject({ dirty: true, v3: true });
  await native.write("note.md", "latest contents");
  await native.remove("temporary.md");
  const second = await native.offlineScan();
  expect(second.upgrade.entries).toHaveLength(1);
  expect(second).toMatchObject({ cursor: 0, commits: 0, uploads: 0, pending: true });
  expect(await native.sync()).toMatchObject({ cursor: 1, pending: false });
  const receiver = await offlinePeer(server.baseUrl, session.cookie, false, remote, true);
  await receiver.runtime.pullOnlyOnce();
  expect(await receiver.adapter.readBytes("note.md")).toEqual(encode("latest contents"));
  expect(await receiver.adapter.exists("temporary.md")).toBe(false);
});

it.each([
  ["desktop", "none"],
  ["mobile", "none"],
  ["desktop", "create"],
  ["mobile", "create"],
  ["desktop", "rename"],
  ["mobile", "rename"],
] as const)(
  "downloads a v3 restore after a v2 deletion on %s with a pending edit of %s",
  async (platform, edit) => {
    const server = await startUpgradeServer();
    onTestFinished(() => server.close());
    const cookie = await signUp(server.baseUrl);
    const remote = await createVault(server.baseUrl, cookie);
    const author = await offlinePeer(server.baseUrl, cookie, platform === "mobile", remote, true);
    const path = "old.md";
    await seedLegacy(
      server.baseUrl,
      remote,
      { [path]: encode("original") },
      {
        path,
        beforeDelete: async () => {},
      },
    );
    await author.runtime.pullOnlyOnce();
    const [[deleted]] = await author.store.readEntries(["all"]);
    expect(deleted).toMatchObject({
      baseDeleted: true,
      baseRevision: 2,
      localKnown: true,
      localDeleted: true,
    });
    expect(deleted!.baseV3).toBeFalsy();
    const other = "other.md";
    let localId: string | undefined;
    if (edit !== "none") {
      if (edit === "rename") {
        const bytes = encode("private");
        await seedLegacy(server.baseUrl, remote, { [other]: bytes }, undefined, {
          async beforeCommit(pending) {
            await author.vault.save(other, bytes);
            await author.store.upsertEntry({
              entryId: pending.entryId,
              path: other,
              revision: 1,
              blobId: pending.blobId,
              hash: pending.hash,
              deleted: false,
              updatedAt: 1,
              localMtime: null,
              localSize: bytes.length,
            });
            const cipher = createSyncCryptoContext(remote.key);
            try {
              const encryptedBytes = await cipher.encryptBlob(bytes, { blobId: pending.blobId! });
              await author.store.putBlob({
                blobId: pending.blobId!,
                hash: pending.hash,
                encryptedBytes,
                cachedAt: 1,
                role: "base",
                refEntryId: pending.entryId,
              });
            } finally {
              cipher.dispose();
            }
            await author.store.setCursor(3);
          },
        });
      }
      await author.disconnect();
      if (edit === "rename") await author.rename(other, path);
      else await author.write("create", path, "private");
      await author.expectOffline();
      const [before] = await author.store.readEntries(["all"]);
      const pending = before.find((row) => row.localPath === path && row.dirty)!;
      expect(pending.pendingMutationId).toBeTruthy();
      expect(pending).toMatchObject({
        queuedV2MutationId: pending.pendingMutationId,
        baseRevision: edit === "rename" ? 1 : 0,
      });
      localId = pending.entryId;
      expect(localId).not.toBe(deleted!.entryId);
    }
    await server.upgrade();
    const next = await author.restart();
    const restorer = await offlinePeer(
      server.baseUrl,
      cookie,
      platform === "desktop",
      remote,
      true,
    );
    const { entries } = await restorer.runtime.listDeletedEntries(null, 25);
    expect(entries).toMatchObject([{ path, entryId: deleted!.entryId, revision: 2 }]);
    expect(await restorer.runtime.restoreDeletedEntries(entries)).toEqual({
      restored: 1,
      failures: [],
    });
    expect(await restorer.adapter.readBytes(path)).toEqual(encode("original"));
    if (edit === "none") {
      expect(await next.adapter.exists(path)).toBe(false);
      await next.sync();
    } else {
      expect(await next.adapter.readBytes(path)).toEqual(encode("private"));
      const result = await next.runtime.syncOnce(undefined);
      expect(next.device.errors).toEqual([]);
      expect(result.complete).toBe(false);
      expect(next.device.diagnostics.getSnapshot().text).toContain(
        'file_snapshot_changed path="old.md" stage="scan"',
      );
      const [after] = await next.store.readEntries(["all"]);
      const copy = after.find((row) => row.entryId === localId)?.localPath;
      if (!copy) throw new Error("Missing offline file");
      if (edit === "rename") expect(copy).toBe(other);
      else expect(copy).toMatch(/^old \(conflict .+\)\.md$/);
      expect(await next.adapter.readBytes(copy)).toEqual(encode("private"));
      expect(await next.store.listDirtyEntries()).toEqual([]);
      expect(await next.store.deferredFiles?.list()).toEqual([]);
      await author.vault.refreshIndex([path, copy]);
      await next.sync();
      await restorer.runtime.pullOnlyOnce();
      expect(await restorer.adapter.readBytes(copy)).toEqual(encode("private"));
      expect(await restorer.store.getEntryByPath(copy)).toMatchObject({
        entryId: localId,
        revision: 1,
      });
    }
    expect(await next.adapter.readBytes(path)).toEqual(encode("original"));
    expect(await next.store.getEntryByPath(path)).toMatchObject({
      entryId: deleted!.entryId,
      revision: 3,
    });
    expect(await next.store.getCursor()).toBe(edit === "none" ? 3 : 4);
    expect(next.network.uploads).toHaveLength(edit === "create" ? 1 : 0);
  },
);
