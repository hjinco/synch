import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startUpgradeServer } from "@synch/sync-testkit/server";
import { expect, it, onTestFinished, vi } from "bun:test";
import metadata from "../../../apps/api/metadata.json";
import { sample } from "../../harness/sample";
import { cli } from "../../harness/clients/cli";
import { offlinePeer } from "../../harness/clients/offline-peer";
import { digest } from "../../harness/wasm";

const encode = (text: string) => new TextEncoder().encode(text);
const hello = (frames: string[]) => frames.map(text => JSON.parse(text)).find(frame => frame.type === "hello_ack");

it("keeps a CLI watcher live across a self-hosted v2 to v3 upgrade", async () => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  const peer = await offlinePeer(server.baseUrl, session.cookie, false, remote, true);
  await peer.write("create", "note.md", "whole file");
  await peer.sync();
  expect(hello(peer.network.received)).toMatchObject({ apiVersion: "2026.12.14" });
  const id = (await peer.store.getEntryByPath("note.md"))!.entryId;

  const native = await cli(server.baseUrl, session.bearer, remote.id, true, { shared: true });
  const stop = await native.watch();
  // Observe the running process without a manual sync or shutdown flush.
  const settled = (cursor: number, text: string) => vi.waitFor(async () => {
    expect(await native.inspect()).toEqual({
      cursor, pending: false, recovering: false,
      entries: [{ path: "note.md", id, hash: digest(encode(text)) }],
    });
    expect(await native.note()).toBe(text);
  }, { timeout: 15000 });

  await settled(1, "whole file");
  await native.write("note.md", "saved on v2");
  await settled(2, "saved on v2");
  await peer.sync();
  expect(await peer.adapter.readBytes("note.md")).toEqual(encode("saved on v2"));

  await server.upgrade();
  const next = await peer.restart();
  await next.write("modify", "note.md", "block file");
  await next.sync();
  expect(hello(next.network.received)).toMatchObject({ apiVersion: metadata.version });
  await settled(3, "block file");
  await native.write("note.md", "saved on v3");
  await settled(4, "saved on v3");
  await stop();

  await next.sync();
  expect(await next.store.getCursor()).toBe(4);
  expect(await next.store.getEntryByPath("note.md")).toMatchObject({ entryId: id, revision: 4 });
  expect(await next.adapter.readBytes("note.md")).toEqual(encode("saved on v3"));
});

it.each(["desktop", "mobile"])("upgrades a shared CLI and offline Obsidian %s vault, then restarts during a v3 PUT", async platform => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  const native = await cli(server.baseUrl, session.bearer, remote.id, true);
  await native.write("note.md", "base");
  const first = await native.sync();
  expect(first).toMatchObject({ cursor: 1, pending: false, upgrade: { markers: 0, entries: [{ path: "note.md", base: 1, v3: false, dirty: false }] } });
  const old = await offlinePeer(server.baseUrl, session.cookie, platform === "mobile", remote, true);
  await old.runtime.pullOnlyOnce();
  expect(hello(old.network.received)).toMatchObject({ apiVersion: "2026.12.14" });
  expect(await old.store.getCursor()).toBe(1);
  expect(await old.adapter.readBytes("note.md")).toEqual(encode("base"));
  const noteId: string = first.upgrade.entries[0].id;
  expect(await old.store.getEntryByPath("note.md")).toMatchObject({ entryId: noteId, revision: 1 });

  await old.disconnect();
  const bytes = sample();
  expect(await old.write("modify", "note.md", "offline edit")).toBe("queued");
  expect(await old.write("create", "large.png", bytes)).toBe("queued");
  await old.runtime.reconcileOnce();
  const [pending] = await old.store.readEntries(["all"]);
  expect(pending).toHaveLength(2);
  expect(pending.every(row => row.pendingStatus === "pending" && !row.pendingV3)).toBe(true);
  const fileId = pending.find(row => row.localPath === "large.png")!.entryId;
  const previousProcess = server.processId;
  await server.upgrade();
  expect(server.processId).not.toBe(previousProcess);
  await native.write("cli.md", "new on CLI");
  const upgraded = await native.sync();
  expect(upgraded).toMatchObject({ cursor: 2, pending: false });
  const cliId: string = upgraded.upgrade.entries.find((row: { path: string }) => row.path === "cli.md").id;
  expect(upgraded.upgrade.entries).toContainEqual({ path: "cli.md", id: cliId, base: 1, remote: 1, v3: true, dirty: false });
  await old.expectOffline();

  const reconnect = await old.restart();
  expect(await reconnect.store.readEntries(["all"])).toEqual([pending]);
  const stop = new Error("Cancelled upgrade transfer");
  let cancelled = false;
  reconnect.network.controls.afterResponse((input, reply) => {
    if (!cancelled && input.url.includes("/objects/") && reply.status === 200 &&
        input.body instanceof ArrayBuffer && input.body.byteLength > 1024 ** 2) {
      cancelled = true;
      reconnect.budget.dispose(stop);
    }
  });
  const interrupted = await reconnect.runtime.syncOnce(undefined);
  expect(hello(reconnect.network.received)).toMatchObject({ apiVersion: metadata.version });
  expect(cancelled, String(reconnect.device.errors)).toBe(true);
  expect(interrupted.complete).toBe(false);
  expect(reconnect.device.errors).toContain(stop);
  const [[journal]] = await reconnect.store.readEntries([{ id: fileId }]);
  expect(journal).toMatchObject({ pendingStatus: "pending", baseRevision: 0, pendingV3: { contentRef: { rootKind: "manifest" } } });
  const mutation = journal.pendingMutationId;
  if (!mutation) throw new Error("Interrupted upload lost its mutation ID");
  expect(journal).toMatchObject({ v3UploadAttempt: { operation: mutation, partition: 1 } });
  const declaration = (store: typeof reconnect.store) =>
    Promise.all(["root", "cursor"].map(part => store.readUploadPart(fileId, mutation, part)));
  const parts = await declaration(reconnect.store);
  expect(parts).toEqual([expect.any(String), expect.any(String)]);
  const cursor = await reconnect.store.getCursor();
  expect(cursor).toBeLessThan(4);

  const final = await old.restart();
  expect(await final.store.getCursor()).toBe(cursor);
  expect(await final.store.readEntries([{ id: fileId }])).toEqual([[journal]]);
  expect(await declaration(final.store)).toEqual(parts);
  await final.sync();
  expect(await declaration(final.store)).toEqual([null, null]);
  expect(final.network.uploads.length).toBeGreaterThan(0);
  expect(final.network.uploads.every(body => body.byteLength < 1024)).toBe(true);
  const expected = [
    { path: "note.md", id: noteId, base: 2, remote: 2, v3: true, dirty: false },
    { path: "large.png", id: fileId, base: 1, remote: 1, v3: true, dirty: false },
    { path: "cli.md", id: cliId, base: 1, remote: 1, v3: true, dirty: false },
  ].sort((a, b) => a.id.localeCompare(b.id));
  const check = async () => {
    const result = await native.sync();
    expect(result).toMatchObject({ cursor: 4, pending: false, uploads: 0, commits: 0 });
    expect(result.upgrade).toEqual({ entries: expected, markers: 0 });
    expect(await final.store.getCursor()).toBe(4);
    expect(await final.store.deferredFiles?.list()).toEqual([]);
    const [rows] = await final.store.readEntries(["all"]);
    for (const row of rows) {
      expect(row.localPath).toBe(row.remotePath);
      expect(row.localPath).toBe(row.basePath);
      expect(row).not.toHaveProperty("pendingMutationId");
      expect(row).not.toHaveProperty("v3UploadAttempt");
    }
    expect(rows.map(row => ({
      path: row.localPath, id: row.entryId, base: row.baseRevision, remote: row.remoteRevision, v3: !!row.baseV3, dirty: row.pendingStatus != null,
    })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(expected);
    for (const [name, content] of [["note.md", "offline edit"], ["cli.md", "new on CLI"]]) {
      expect(await native.text(name)).toBe(content);
      expect(await final.adapter.readBytes(name)).toEqual(encode(content));
    }
    expect(await native.digest()).toBe(digest(bytes));
    expect(digest(await final.adapter.readBytes("large.png"))).toBe(digest(bytes));
  };
  await check();
  final.network.uploads.length = 0;
  await final.sync();
  expect(final.network.uploads).toHaveLength(0);
  await check();

  // Both clients start with fresh sockets after the server reports v2 again.
  await server.downgrade();
  await native.pull("server_update_required");
  const blocked = await old.restart();
  await expect(blocked.runtime.pullOnlyOnce()).rejects.toMatchObject({ code: "server_update_required" });
  expect(blocked.network.sent.map(text => JSON.parse(text).type)).toEqual(["hello"]);
  expect(await blocked.store.getCursor()).toBe(4);
  expect(await blocked.adapter.readBytes("note.md")).toEqual(encode("offline edit"));
  await server.upgrade();
  expect(await native.pull()).toBe(4);
  const resumed = await old.restart();
  await resumed.runtime.pullOnlyOnce();
  expect(await resumed.store.getCursor()).toBe(4);
});
