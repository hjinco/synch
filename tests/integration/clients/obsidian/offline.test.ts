import { createVault, signUp, type TestVault } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { offlinePeer } from "../../../harness/clients/offline-peer";
import { digest } from "../../../harness/wasm";

let server: TestServer;
let cookie: string;
beforeAll(async () => {
  server = await startServer("self-host");
  cookie = await signUp(server.baseUrl);
});
afterAll(async () => {
  await server?.close();
});

const encode = (value: string) => new TextEncoder().encode(value);

function setup(mobile: boolean, remote: TestVault) {
  return offlinePeer(server.baseUrl, cookie, mobile, remote);
}

it("joins an existing V3 vault after queuing local notes before protocol negotiation", async () => {
  const remote = await createVault(server.baseUrl, cookie);
  const reader = await offlinePeer(server.baseUrl, cookie, true, remote, true);
  await reader.vault.save("note.md", encode("shared"));
  await reader.runtime.reconcileOnce();
  const [[draft]] = await reader.store.readEntries(["all"]);
  expect(draft?.pendingEncryptedMetadata).toBeTruthy();
  expect(draft?.pendingV3).toBeUndefined();

  const writer = await offlinePeer(server.baseUrl, cookie, false, remote, true);
  await writer.vault.save("note.md", encode("shared"));
  await writer.sync();
  const original = await writer.store.getEntryByPath("note.md");
  expect(original?.v3).toBeDefined();
  expect(original?.entryId).not.toBe(draft?.entryId);
  await reader.sync();
  expect((await reader.store.getEntryByPath("note.md"))?.entryId).toBe(original?.entryId);
  expect(await reader.store.getCursor()).toBe(1);
  expect(reader.network.uploads).toHaveLength(0);
  expect(reader.network.downloads).toHaveLength(0);
  expect(await reader.adapter.readBytes("note.md")).toEqual(encode("shared"));
});

describe.each(["desktop", "mobile"])("offline v3 drafts on Obsidian %s", (platform) => {
  const mobile = platform === "mobile";
  it("reopens sealed edits with an expired token and commits only the latest intent once", async () => {
    const remote = await createVault(server.baseUrl, cookie);
    const local = await setup(mobile, remote);
    const { vault } = local;
    for (const name of ["edit.md", "move.md", "remove.md"]) await vault.save(name, encode(name));
    await local.sync();
    expect(await local.store.getCursor()).toBe(3);
    const peer = await setup(mobile, remote);
    await peer.runtime.pullOnlyOnce();
    expect(await peer.store.getCursor()).toBe(3);
    await local.disconnect();
    expect(await local.write("create", "new.md", "first")).toBe("queued");
    expect(await local.write("modify", "new.md", "last")).toBe("queued");
    expect(await local.write("modify", "edit.md", "draft")).toBe("queued");
    expect(await local.write("modify", "edit.md", "final")).toBe("queued");
    expect(await local.rename("move.md", "moved.md")).toBe("queued");
    await vault.remove("remove.md");
    expect(await local.device.change({ operation: "delete", path: "remove.md" })).toBe("queued");
    expect(await local.write("create", "temporary.md", "discarded")).toBe("queued");
    await vault.remove("temporary.md");
    await local.device.change({ operation: "delete", path: "temporary.md" });
    await local.runtime.reconcileOnce();
    const [rows] = await local.store.readEntries(["all"]);
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.dirty).toBe(true);
      expect(row.pendingEncryptedMetadata).toBeTruthy();
      if (row.localPath !== "new.md") {
        expect(row.baseV3).toBeDefined();
        expect(row.pendingBaseRevision).toBe(1);
        expect(row.pendingBaseV3).toEqual(row.baseV3);
        expect(row.pendingV3).toBeDefined();
      }
    }
    expect(rows.find((r) => r.localPath === "new.md")).toMatchObject({
      pendingBaseRevision: 0,
      pendingHash: digest(encode("last")),
    });
    expect(rows.find((r) => r.localPath === "edit.md")?.pendingHash).toBe(digest(encode("final")));
    const moved = rows.find((r) => r.localPath === "moved.md")!;
    expect(moved.basePath).toBe("move.md");
    expect(moved.pendingV3?.contentRef).toEqual(moved.baseV3?.contentRef);
    expect(rows.find((r) => r.basePath === "remove.md")?.pendingOp).toBe("delete");

    const next = await local.restart();
    await local.expectOffline();
    expect(await next.store.readEntries(["all"])).toEqual([rows]);
    await next.sync();
    await next.sync();
    const commits: { entryId: string }[] = next.network.sent
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.type === "commit_mutations")
      .flatMap((frame) => frame.mutations);
    expect(commits.map((m) => m.entryId).sort()).toEqual(rows.map((row) => row.entryId).sort());
    expect(await next.store.getCursor()).toBe(7);
    expect((await next.store.getEntryByPath("new.md"))?.v3?.contentRef?.rootKind).toBe("block");
    await peer.runtime.pullOnlyOnce();
    expect(await peer.store.getCursor()).toBe(7);
    expect(await peer.adapter.readBytes("new.md")).toEqual(encode("last"));
    expect(await peer.adapter.readBytes("edit.md")).toEqual(encode("final"));
    expect(await peer.adapter.readBytes("moved.md")).toEqual(encode("move.md"));
    expect(await peer.adapter.exists("move.md")).toBe(false);
    expect(await peer.adapter.exists("remove.md")).toBe(false);
  });

  it("keeps the prior draft and the newer local file when the vault key is missing", async () => {
    const remote = await createVault(server.baseUrl, cookie);
    const local = await setup(mobile, remote);
    const { vault } = local;
    await vault.save("note.md", encode("base"));
    await local.sync();
    await local.disconnect();
    expect(await local.write("modify", "note.md", "sealed")).toBe("queued");
    const [before] = await local.store.readEntries(["all"]);
    expect(before).toMatchObject([
      { pendingV3: expect.any(Object), pendingHash: digest(encode("sealed")) },
    ]);
    // The session can disappear after Obsidian has admitted a file event.
    vault.duringNextRead(async () => {
      local.device.key = null;
    });
    await expect(local.write("modify", "note.md", "interrupted")).rejects.toThrow(
      "Vault session is not loaded",
    );
    expect(await local.store.readEntries(["all"])).toEqual([before]);
    // Further saves while locked have no change event for the engine.
    await vault.save("note.md", encode("still local"));
    await expect(local.runtime.reconcileOnce()).rejects.toThrow("Vault session is not loaded");
    expect(await local.store.readEntries(["all"])).toEqual([before]);
    const next = await local.restart();
    await local.expectOffline();
    expect(await next.store.readEntries(["all"])).toEqual([before]);
    expect(await vault.adapter.readBytes("note.md")).toEqual(encode("still local"));
    await next.sync();
    await next.sync();
    expect(await next.store.getCursor()).toBe(2);
    const peer = await setup(mobile, remote);
    await peer.runtime.pullOnlyOnce();
    expect(await peer.adapter.readBytes("note.md")).toEqual(encode("still local"));
  });
});
