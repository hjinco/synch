import { createVault, signUp, signUpSession } from "@synch/sync-testkit/account";
import { startUpgradeServer } from "@synch/sync-testkit/server";
import { expect, it, onTestFinished } from "bun:test";
import { cli } from "../../harness/clients/cli";
import { seedLegacy } from "../../harness/legacy";
import { offlinePeer } from "../../harness/clients/offline-peer";
import { digest } from "../../harness/wasm";

const encode = (text: string) => new TextEncoder().encode(text);

it.each(["refused write", "snapshot growth"])("protects the remote settings owner on first sync after %s", async fault => {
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
    peer.adapter.getFileSize = async name => {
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
});

it.each([
  ["unknown", "v2"], ["unknown", "v3"], ["v2", "v2"], ["v2", "v3"], ["v3", "v3"],
])("reconciles offline creates, saves and deletes from %s to %s during grace", async (before, after) => {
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
  expect(initial).toEqual([]);
  expect(await local.store.listDirtyEntries()).toHaveLength(3);
  await local.write("modify", "note.md", "latest");
  await peer.vault.remove("temporary.md");
  await local.device.change({ operation: "delete", path: "temporary.md" });
  await peer.vault.save("scan.md", encode("changed on disk"));
  await local.runtime.reconcileOnce();
  const [rows] = await local.store.readEntries(["all"]);
  expect(rows).toEqual([]);
  expect(await local.store.listDirtyEntries()).toHaveLength(2);
  expect((await local.store.getEntryByPath("note.md"))?.hash).toBe(digest(encode("latest")));
  expect((await local.store.getEntryByPath("scan.md"))?.hash).toBe(digest(encode("changed on disk")));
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

it.each([
  ["modify", "after"], ["delete", "after"], ["delete", "before"],
] as const)("recovers offline %s after interruption %s a v2 commit and upgrade", async (operation, timing) => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const cookie = await signUp(server.baseUrl);
  const remote = await createVault(server.baseUrl, cookie);
  const peer = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await peer.runtime.pullOnlyOnce();
  await peer.write("create", "note.md", "original");
  expect(await peer.store.readEntries(["all"])).toEqual([[]]);
  const [draft] = await peer.store.listDirtyEntries();
  // Stop after the durable dispatch boundary, on either side of the server commit.
  const transact = peer.store.transactEntries.bind(peer.store);
  const crash = new Error("Lost commit acknowledgement");
  peer.store.transactEntries = async (...args) => {
    if (peer.network.sent.some(frame => JSON.parse(frame).type === "commit_mutations")) throw crash;
    const result = await transact(...args);
    if (timing === "before" && args[0].op === "dispatchV2") throw crash;
    return result;
  };
  expect((await peer.runtime.syncOnce(undefined)).complete).toBe(false);
  expect(peer.device.errors).toContain(crash);
  expect(peer.network.sent.some(frame => JSON.parse(frame).type === "commit_mutations")).toBe(timing === "after");
  const [sent] = await peer.store.readEntries(["all"]);
  expect(sent[0]).not.toHaveProperty("queuedV2MutationId");
  expect(sent[0]!.pendingMutationId).toBe(draft!.mutationId);
  const local = await peer.restart();
  await local.disconnect();
  if (operation === "modify") await local.write("modify", "note.md", "latest");
  else {
    await peer.vault.remove("note.md");
    await local.device.change({ operation, path: "note.md" });
  }
  await local.runtime.reconcileOnce();
  const expected = operation === "delete"
    ? [{ ...sent[0], deletedAfterV2MutationId: sent[0]!.pendingMutationId }]
    : sent;
  expect(await local.store.readEntries(["all"])).toEqual([expected]);
  await local.expectOffline();
  await server.upgrade();
  const next = await peer.restart();
  await next.sync();
  await next.sync();
  expect(await next.store.getCursor()).toBe(timing === "after" ? 2 : 0);
  if (timing === "before") expect(await next.store.readEntries(["all"])).toEqual([[]]);
  const receiver = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await receiver.runtime.pullOnlyOnce();
  if (operation === "modify") expect(await receiver.adapter.readBytes("note.md")).toEqual(encode("latest"));
  else expect(await receiver.adapter.exists("note.md")).toBe(false);
});

it("commits unaffected files when a note is saved again during upload", async () => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const cookie = await signUp(server.baseUrl);
  const remote = await createVault(server.baseUrl, cookie);
  const peer = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await peer.runtime.pullOnlyOnce();
  const paths = ["a.md", "b.md", "c.md"];
  for (const path of paths) await peer.write("create", path, path);
  const initial = await peer.store.listDirtyEntries();
  expect(initial).toHaveLength(paths.length);
  const original = initial.find(row => row.hash === digest(encode("b.md")))!;
  // Pause the three uploads together, regardless of PUT order.
  await peer.network.controls.during("upload",
    () => peer.runtime.syncOnce(undefined),
    async () => { await peer.write("modify", "b.md", "latest"); },
    { count: paths.length },
  );
  expect(peer.device.errors).toEqual([]);
  const committedIds = (): string[] => peer.network.sent.map(frame => JSON.parse(frame))
    .filter(frame => frame.type === "commit_mutations").flatMap(frame => frame.mutations)
    .map(mutation => mutation.mutationId);
  const siblings = initial.filter(row => row !== original).map(row => row.mutationId);
  expect(committedIds()).toEqual(expect.arrayContaining(siblings));
  await peer.sync();
  expect(committedIds()).not.toContain(original.mutationId);
  expect(committedIds()).toHaveLength(paths.length);
  const receiver = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await receiver.runtime.pullOnlyOnce();
  expect(await receiver.adapter.readBytes("b.md")).toEqual(encode("latest"));
});

it("sends no commit when the only new file is deleted during upload", async () => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const cookie = await signUp(server.baseUrl);
  const remote = await createVault(server.baseUrl, cookie);
  const peer = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await peer.runtime.pullOnlyOnce();
  await peer.write("create", "draft.md", "temporary");
  await peer.network.controls.during("upload", () => peer.runtime.syncOnce(undefined), async () => {
    await peer.vault.remove("draft.md");
    await peer.device.change({ operation: "delete", path: "draft.md" });
  });
  expect(peer.device.errors).toEqual([]);
  expect(await peer.store.readEntries(["all"])).toEqual([[]]);
  await peer.sync();
  expect(peer.network.sent.some(frame => JSON.parse(frame).type === "commit_mutations")).toBe(false);
  expect(await peer.store.getCursor()).toBe(0);
});

it("shrinks a large Markdown file downloaded by the CLI before upgrade", async () => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  const native = await cli(server.baseUrl, session.bearer, remote.id, true);
  const original = "x".repeat(9 * 1024 * 1024);
  await seedLegacy(server.baseUrl, remote, { "note.md": encode(original) });
  expect(await native.pull()).toBe(1);
  expect((await native.note()).length).toBe(original.length);
  await server.upgrade();
  const peer = await offlinePeer(server.baseUrl, session.cookie, false, remote, true);
  await peer.runtime.pullOnlyOnce();
  await peer.write("modify", "note.md", "short");
  await peer.sync();
  expect(await native.pull()).toBe(2);
  expect(await native.note()).toBe("short");
});

it.each(["v2", "v3"])("uses the last confirmed %s on CLI scans across process restarts", async version => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  if (version === "v3") await server.upgrade();
  const native = await cli(server.baseUrl, session.bearer, remote.id, true);
  expect(await native.pull()).toBe(0);
  await native.write("note.md", "draft");
  await native.write("temporary.md", "discard");
  const first = await native.offlineScan();
  expect(first.upgrade.entries).toHaveLength(2);
  for (const entry of first.upgrade.entries) expect(entry).toMatchObject({ dirty: true, v3: version === "v3" });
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
  ["desktop", "none"], ["mobile", "none"],
  ["desktop", "create"], ["mobile", "create"],
  ["desktop", "rename"], ["mobile", "rename"],
] as const)("downloads a v3 restore after a v2 deletion on %s with a pending edit of %s", async (platform, edit) => {
  const server = await startUpgradeServer();
  onTestFinished(() => server.close());
  const cookie = await signUp(server.baseUrl);
  const remote = await createVault(server.baseUrl, cookie);
  const author = await offlinePeer(server.baseUrl, cookie, platform === "mobile", remote, true);
  const path = "old.md";
  await author.runtime.pullOnlyOnce();
  await author.write("create", path, "original");
  await author.sync();
  await author.vault.remove(path);
  await author.device.change({ operation: "delete", path });
  await author.sync();
  const [[deleted]] = await author.store.readEntries(["all"]);
  expect(deleted).toMatchObject({ baseDeleted: true, baseRevision: 2, localKnown: true, localDeleted: true });
  expect(deleted!.baseV3).toBeFalsy();
  const other = "other.md";
  let localId: string | undefined;
  if (edit !== "none") {
    if (edit === "rename") {
      await author.write("create", other, "private");
      await author.sync();
    }
    await author.disconnect();
    if (edit === "rename") await author.rename(other, path);
    else await author.write("create", path, "private");
    await author.expectOffline();
    const [pending] = await author.store.listDirtyEntries();
    expect(pending).toMatchObject({ baseRevision: edit === "rename" ? 1 : 0 });
    const [before] = await author.store.readEntries(["all"]);
    const saved = before.find(row => row.localPath === path);
    if (edit === "rename") expect(saved).toMatchObject({ queuedV2MutationId: pending!.mutationId });
    else expect(saved).toBeUndefined();
    localId = pending!.entryId;
    expect(localId).not.toBe(deleted!.entryId);
  }
  await server.upgrade();
  const next = await author.restart();
  const restorer = await offlinePeer(server.baseUrl, cookie, platform === "desktop", remote, true);
  const { entries } = await restorer.runtime.listDeletedEntries(null, 25);
  expect(entries).toMatchObject([{ path, entryId: deleted!.entryId, revision: 2 }]);
  expect(await restorer.runtime.restoreDeletedEntries(entries)).toEqual({ restored: 1, failures: [] });
  expect(await restorer.adapter.readBytes(path)).toEqual(encode("original"));
  if (edit === "none") {
    expect(await next.adapter.exists(path)).toBe(false);
    await next.sync();
  } else {
    expect(await next.adapter.readBytes(path)).toEqual(encode("private"));
    const result = await next.runtime.syncOnce(undefined);
    expect(next.device.errors).toEqual([]);
    expect(result.complete).toBe(false);
    expect(next.device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", path: "old.md", stage: "scan",
    }));
    const [after] = await next.store.readEntries(["all"]);
    const offline = after.find(row => row.localHash === digest(encode("private")));
    if (edit === "rename") expect(offline?.entryId).toBe(localId);
    const copy = offline?.localPath;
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
    expect(await restorer.store.getEntryByPath(copy)).toMatchObject({ entryId: offline!.entryId, revision: 1 });
  }
  expect(await next.adapter.readBytes(path)).toEqual(encode("original"));
  expect(await next.store.getEntryByPath(path)).toMatchObject({ entryId: deleted!.entryId, revision: 3 });
  expect(await next.store.getCursor()).toBe(edit === "none" ? 3 : 4);
  expect(next.network.uploads).toHaveLength(edit === "create" ? 1 : 0);
});
