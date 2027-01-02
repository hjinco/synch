import { it, expect, vi } from "bun:test";
import { waitForAutomaticSync } from "../world";
import { expectSubmittedUpload } from "../observations";
import { sample } from "../sample";
import { MiB, path, changes, newBytes, hash, encode } from "./context";
import type { Context, Replica } from "./context";

function varyListingMtime({ adapter }: Replica["vault"], path: string) {
  const stat = adapter.statFile.bind(adapter);
  let clock = 100;
  adapter.statFile = async name => {
    const current = await stat(name);
    return current && name === path ? { ...current, mtime: clock++ } : current;
  };
  return () => { adapter.statFile = stat; };
}

// Keep the initial listing valid, including V2's pre-upload stat. Change the
// timestamp only once bytes are read so verification must compare both reads.
function varyReadMtime({ adapter }: Replica["vault"], path: string, alternate?: Uint8Array) {
  const stat = adapter.statFile.bind(adapter);
  const read = adapter.readBytes.bind(adapter);
  let reads = 0;
  adapter.statFile = async name => {
    const current = await stat(name);
    return current && name === path ? { ...current, mtime: current.mtime + reads } : current;
  };
  adapter.readBytes = async name => {
    if (name !== path) return read(name);
    reads++;
    return alternate && reads % 2 === 0 ? alternate.slice() : read(name);
  };
  return () => {
    adapter.statFile = stat;
    adapter.readBytes = read;
  };
}

async function reportModify(device: Replica["device"], { adapter }: Replica["vault"], path: string) {
  const currentStat = () => adapter.statFile(path);
  await device.change({
    operation: "modify", path,
    file: { stat: await currentStat(), currentStat, readBytes: () => adapter.readBytes(path) },
  });
}

export function snapshots({ setup, protocol, mobile, baseUrl }: Context) {
  async function expectRemote(remote: Replica["remote"], path: string, bytes: Uint8Array) {
    const peer = await setup(undefined, { remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
  }

  it("shares the discovery snapshot through upload and commit", async () => {
    const { device, vault, runtime, store } = await setup();
    for (const [baseRevision, bytes] of [sample(), encode("edited")].entries()) {
      const accepted = await store.readEntries(["all"]);
      vault.reads.length = 0;
      await vault.save(path, bytes);
      await runtime.reconcileOnce();
      expect(await store.readEntries(["all"])).toEqual(accepted);
      expect(await store.listDirtyEntries()).toMatchObject([{ baseRevision, hash: hash(bytes) }]);
      const sync = await device.network.controls.during("commit", () => runtime.syncOnce(undefined), async () => {
        const [submitted] = await store.readEntries(["all"]);
        expect(submitted).toMatchObject([{ baseRevision, pendingHash: hash(bytes) }]);
        expectSubmittedUpload(submitted[0], protocol);
      });
      expect(sync.complete).toBe(true);
      expect(device.errors).toEqual([]);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toMatchObject([{ baseRevision: baseRevision + 1, baseHash: hash(bytes) }]);
      expect(rows[0].pendingStatus).toBeUndefined();
      const rootKind = baseRevision === 0 ? "manifest" : "block";
      expect(rows[0].baseV3?.contentRef?.rootKind).toBe(protocol === "v3" ? rootKind : undefined);
      expect(vault.reads).toEqual([{ api: "vault", size: bytes.length }]);
    }
    expect(runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
    expect(runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(0);
  });

  it("retains all small notes while other scan reads wait for workers", async () => {
    const { vault, runtime, store, device } = await setup();
    const count = 48;
    for (let i = 0; i < count; i++) await vault.save(`notes/${i}.md`, encode(`note-${i}`));
    await runtime.reconcileOnce();
    expect(vault.reads).toHaveLength(count);
    vault.reads.length = 0;
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    expect(vault.reads).toEqual([]);
    expect(await store.getCursor()).toBe(count);
    expect(await store.listDirtyEntries(10)).toEqual([]);
    expect(device.errors).toEqual([]);
  });

  it("syncs files at the bulk limit and one byte above alongside a note", async () => {
    // V2 holds plaintext plus three envelopes. V3 holds scratch, two
    // snapshots and four framed copies for an input below the block cap.
    const bulk = protocol === "v2" ? MiB + 3 * (MiB + 33) : 4 * MiB + 6 * MiB;
    const { device, runtime, store, vault, budget } = await setup(bulk);
    await vault.save("large.png", new Uint8Array(MiB + 1));
    await vault.save(path, new Uint8Array(MiB));
    await vault.save("note.md", new Uint8Array([65]));
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    expect(device.errors).toEqual([]);
    expect(vault.reads.some(read => read.size === MiB + 1)).toBe(true);
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.localPath)).toEqual(expect.arrayContaining(["note.md", path, "large.png"]));
    expect(rows.every(row => row.pendingStatus == null)).toBe(true);
    expect(await vault.adapter.exists("large.png")).toBe(true);
    const metrics = runtime.admissionMetrics()!;
    expect(metrics.peakChargedBytes).toBeGreaterThanOrEqual(bulk);
    expect(metrics.peakChargedBytes).toBeLessThanOrEqual(budget.limit!);
    expect(metrics.peakLegacyOverageBytes).toBe(0);
    expect(metrics.peakExclusiveOverageBytes).toBe(0);
  });

  it("reprices a pending attachment when it outgrows the budget", async () => {
    const { runtime, vault, store, device } = await setup(10 * MiB);
    await vault.save(path, new Uint8Array(3));
    await runtime.reconcileOnce();
    vault.reads.length = 0;
    await vault.save(path, new Uint8Array(3 * MiB));
    await vault.save("note.md", Uint8Array.of(65));
    await runtime.syncOnce(undefined);
    expect(device.errors).toEqual([]);
    expect(vault.reads.some(read => read.size === 3 * MiB)).toBe(true);
    const [rows] = await store.readEntries(["all"]);
    expect(rows.find(row => row.localPath === "note.md")?.pendingStatus).toBeUndefined();
    expect(rows.find(row => row.localPath === "note.md")).toMatchObject({ baseRevision: 1 });
    expect(rows.find(row => row.localPath === path)?.pendingStatus).toBeUndefined();
    expect(rows.find(row => row.localPath === path)).toMatchObject({ baseRevision: 1, baseHash: hash(new Uint8Array(3 * MiB)) });
    expect(await vault.adapter.getFileSize(path)).toBe(3 * MiB);
  });

  const replacements = protocol === "v3" ? ["large.md"] : ["large.md", path];
  it.each(replacements)("round-trips a large snapshot through restart, watcher edit and replacement of %s", async name => {
    const bulk = 4 * MiB;
    const original = new Uint8Array(10 * MiB).fill(65);
    const first = await setup(bulk);
    await first.vault.save(name, original);
    await first.runtime.reconcileOnce();
    expect(await first.store.listDirtyEntries(10)).toHaveLength(1);
    expect(await first.store.readEntries(["all"])).toEqual([[]]);
    await first.close();
    const sender = await setup(bulk, first);
    expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
    expect(sender.runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBeGreaterThan(0);
    const peer = await setup(bulk, { remote: first.remote });
    expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
    expect(hash(await peer.vault.adapter.readBytes(name))).toBe(hash(original));
    const edited = original.slice();
    edited[0] = 66;
    const accepted = await peer.store.readEntries(["all"]);
    await peer.vault.save(name, edited);
    await reportModify(peer.device, peer.vault, name);
    expect(await peer.store.listDirtyEntries(10)).toMatchObject([{ hash: hash(edited) }]);
    expect(await peer.store.readEntries(["all"])).toEqual(accepted);
    await peer.close();
    const next = await setup(bulk, peer);
    expect((await next.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(true);
    expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
    expect(hash(await sender.vault.adapter.readBytes(name))).toBe(hash(edited));
    for (const client of [sender, next]) {
      expect(await client.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
      expect(await client.store.listDirtyEntries(10)).toEqual([]);
      expect(client.runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
    }
  });

  it("verifies a large rename and deletion, resuming a published v3 move after restart", async () => {
    const bulk = 4 * MiB;
    const bytes = new Uint8Array(10 * MiB).fill(1);
    const to = "moved.png";
    const sender = await setup(bulk);
    await sender.vault.save(path, bytes);
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    let peer = await setup(bulk, { remote: sender.remote });
    expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
    const adapter = sender.vault.adapter;
    await sender.vault.save(to, bytes);
    await sender.vault.remove(path);
    await sender.device.change({
      operation: "rename", oldPath: path, path: to, fromIncluded: true,
      file: { stat: await adapter.statFile(to), currentStat: () => adapter.statFile(to), readBytes: () => adapter.readBytes(to) },
    });
    expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);

    const files = peer.vault.adapter;
    if (protocol === "v3") {
      const move = files.moveVerifiedFile.bind(files);
      files.moveVerifiedFile = async (...args) => {
        expect(await move(...args)).toBe(true);
        return false; // Published, but no receipt reached the runtime.
      };
      await peer.close();
      peer = await setup(bulk, peer);
      await peer.runtime.syncOnce(undefined);
      expect(await files.exists(to)).toBe(true);
      expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
      files.moveVerifiedFile = move;
      await peer.close();
      peer = await setup(bulk, peer);
    }
    expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
    expect(await files.exists(path)).toBe(false);
    expect(hash(await files.readBytes(to))).toBe(hash(bytes));
    expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
    await sender.vault.remove(to);
    await sender.device.change({ operation: "delete", path: to });
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
    expect(await files.exists(to)).toBe(false);
    expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
    if (protocol === "v3") {
      // The resumed move and deletion only need two file buffers.
      expect(peer.runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(mobile ? 8 * MiB : 0);
    }
    expect(peer.runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
  });

  it("retries a deferred startup scan without a new save or manual sync", async () => {
    const sender = await setup();
    const { vault, device, runtime } = sender;
    await vault.save(path, encode("waiting"));
    await vault.save("other.md", encode("ready"));
    const restore = varyListingMtime(vault, path);
    await runtime.startAutoSync();
    await runtime.drain();
    expect(await sender.store.getCursor()).toBe(1);
    expect(device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", stage: "scan", check: "listing",
    }));
    restore();
    await waitForAutomaticSync([device], 2, 5000);
    expect(device.starts.filter(source => source === "snapshot_retry")).toHaveLength(1);
    expect(device.notices.some(event => event.type === "retry_scheduled")).toBe(false);
    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.vault.adapter.readBytes(path)).toEqual(encode("waiting"));
    expect(await peer.vault.adapter.readBytes("other.md")).toEqual(encode("ready"));
    expect(device.errors).toEqual([]);
  });

  it("recovers a deferred watcher read even when the editor sends no more events", async () => {
    const { vault, runtime, device, remote } = await setup();
    await vault.save(path, encode("draft"));
    await runtime.startAutoSync();
    await runtime.drain();
    await runtime.reconcileOnce();
    // The editor replaces five bytes without advancing the indexed mtime.
    await vault.adapter.writeBinary(path, encode("fresh"));
    const restore = varyReadMtime(vault, path, encode("other"));
    await reportModify(device, vault, path);
    expect(device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", stage: "event", check: "content",
    }));
    restore();
    await waitForAutomaticSync([device], 2, 5000);
    const peer = await setup(undefined, { remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.vault.adapter.readBytes(path)).toEqual(encode("fresh"));
    expect(device.errors).toEqual([]);
  });

  it.runIf(protocol === "v3")("quietly retries a save that supersedes the draft before upload planning", async () => {
    const { vault, runtime, device, remote, store } = await setup();
    const name = "note.md";
    const saved = encode("final");
    await vault.save(name, encode("draft"));
    // Save while the selected draft's encrypted metadata is being verified.
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const hook = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      const result = await decrypt(...args);
      await vault.save(name, saved);
      await reportModify(device, vault, name);
      return result;
    });
    try {
      await runtime.startAutoSync();
      await runtime.drain();
    } finally {
      hook.mockRestore();
    }
    expect(device.errors).toEqual([]);
    expect(device.notices).toContainEqual(expect.objectContaining({ type: "retry_scheduled" }));
    await waitForAutomaticSync([device], 1, 5000);
    expect(await store.getCursor()).toBe(1);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(device.errors).toEqual([]);
    await expectRemote(remote, name, saved);
  });

  it("discards the draft on a save event during upload", async () => {
    const { vault, runtime, device, remote, store } = await setup();
    const name = "note.md";
    const saved = encode("final");
    await vault.save(name, encode("draft"));
    await device.network.controls.during("upload", async () => {
      await runtime.startAutoSync();
      await runtime.drain();
    }, async () => {
      // A direct write leaves Obsidian's indexed size and mtime unchanged.
      await vault.adapter.writeBinary(name, saved);
      await reportModify(device, vault, name);
    });
    await waitForAutomaticSync([device], 1, 5000);
    expect(await store.getCursor()).toBe(1);
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(saved) }]);
    expect(device.errors).toEqual([]);
    await expectRemote(remote, name, saved);
  });

  it("keeps the submitted record intact when a save arrives during commit", async () => {
    const { vault, runtime, device, remote, store } = await setup();
    const name = "note.md";
    const draft = encode("draft");
    const saved = encode("final");
    await vault.save(name, draft);
    await device.network.controls.during("commit", () => runtime.syncOnce(undefined), async () => {
      const submitted = await store.readEntries(["all"]);
      expect(submitted).toMatchObject([[{ pendingHash: hash(draft) }]]);
      expectSubmittedUpload(submitted[0][0], protocol);
      await vault.save(name, saved);
      await reportModify(device, vault, name);
      expect(await store.readEntries(["all"])).toEqual(submitted);
      expect(await store.listDirtyEntries()).toHaveLength(1);
    });
    await runtime.syncOnce(undefined);
    expect(device.errors).toEqual([]);
    expect(await store.getCursor()).toBe(2);
    expect(await store.listDirtyEntries()).toEqual([]);
    await expectRemote(remote, name, saved);
  });

  it("reuses the event hash and owns the buffer even when the adapter reuses its view", async () => {
    const { vault, device, runtime, content, remote, store } = await setup();
    await runtime.reconcileOnce();
    const name = "note.md";
    const original = encode("first");
    const view = original.slice();
    await vault.save(name, original);
    const currentStat = () => vault.adapter.statFile(name);
    const digest = vi.spyOn(content, "hashAndReturnBytes");
    const readBytes = vi.fn(async () => view);
    await device.change({ operation: "create", path: name, file: { stat: await currentStat(), currentStat, readBytes } });
    view.fill(0);
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    expect(await store.getCursor()).toBe(1);
    await runtime.reconcileOnce();
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(vault.reads).toEqual([]);
    await expectRemote(remote, name, original);
  });

  it.each(["final", "longer"])("recovers a missed save of %s on the next scan without checking at commit", async text => {
    const { vault, runtime, store, device, remote } = await setup();
    const name = "note.md";
    const draft = encode("draft");
    const replacement = encode(text);
    await vault.save(name, draft);
    const stat = vi.spyOn(vault.adapter, "statFile");
    const size = vi.spyOn(vault.adapter, "getFileSize");
    await device.network.controls.during("upload", () => runtime.syncOnce(undefined), async () => {
      await vault.save(name, replacement);
      stat.mockClear();
      size.mockClear();
    });
    expect(stat).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
    expect(vault.reads).toEqual([{ api: "vault", size: draft.length }]);
    expect(await store.getCursor()).toBe(1);
    expect(await store.listDirtyEntries(10)).toEqual([]);
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseHash: hash(draft), baseRevision: 1 }]);
    await runtime.reconcileOnce();
    expect(await store.listDirtyEntries(10)).toHaveLength(1);
    await runtime.syncOnce(undefined);
    expect(await store.getCursor()).toBe(2);
    await expectRemote(remote, name, replacement);
  });

  it("reconciles a missed deletion after the commit without restoring the file", async () => {
    const { vault, runtime, device, store, remote } = await setup();
    const name = "removed.md";
    await vault.save(name, encode("draft"));
    await device.network.controls.during("commit", () => runtime.syncOnce(undefined), () => vault.remove(name));
    expect(await store.getCursor()).toBe(1);
    expect(vault.reads).toEqual([{ api: "vault", size: 5 }]);
    expect(await vault.adapter.exists(name)).toBe(false);
    await runtime.reconcileOnce();
    expect(await store.listDirtyEntries(10)).toMatchObject([{ op: "delete" }]);
    await runtime.syncOnce(undefined);
    expect(await store.getCursor()).toBe(2);
    expect(await vault.adapter.exists(name)).toBe(false);
    const peer = await setup(undefined, { remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.store.getCursor()).toBe(2);
    expect(await peer.vault.adapter.exists(name)).toBe(false);
  });

  it("trusts unchanged metadata until an event supplies the missed same-size edit", async () => {
    const { vault, runtime, store, device, remote } = await setup();
    const name = "same.md";
    await vault.save(name, encode("draft"));
    await device.network.controls.during("upload", () => runtime.syncOnce(undefined), async () => {
      await vault.adapter.writeBinary(name, encode("final"));
    });
    expect(await store.getCursor()).toBe(1);
    await runtime.reconcileOnce();
    expect(vault.reads).toEqual([{ api: "vault", size: 5 }]);
    expect(await store.listDirtyEntries(10)).toEqual([]);
    await reportModify(device, vault, name);
    await runtime.syncOnce(undefined);
    expect(await store.getCursor()).toBe(2);
    await expectRemote(remote, name, encode("final"));
  });

  async function pendingNoteDownload() {
    const sender = await setup();
    const name = "note.md";
    await sender.vault.save(name, encode("first"));
    await sender.runtime.syncOnce(undefined);
    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.syncOnce(undefined);
    await peer.vault.refreshIndex([name]);
    await peer.runtime.reconcileOnce();
    await sender.vault.save(name, encode("second"));
    await sender.runtime.syncOnce(undefined);
    return { sender, peer, name };
  }

  it.runIf(protocol === "v3")("quietly rechecks a matching local save during download", async () => {
    const { peer, name } = await pendingNoteDownload();
    const { device, vault, store, runtime } = peer;
    const saved = encode("second");
    await device.network.controls.during("download", async () => {
      await runtime.startAutoSync();
      await runtime.drain();
    }, async () => {
      await vault.save(name, saved);
      await reportModify(device, vault, name);
    });
    expect(device.errors).toEqual([]);
    expect(device.notices).toContainEqual(expect.objectContaining({ type: "retry_scheduled" }));
    await waitForAutomaticSync([device], 2, 5000);
    expect(await vault.adapter.readBytes(name)).toEqual(saved);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(device.conflicts).toEqual([]);
    expect(device.errors).toEqual([]);
  });

  it("retries a deferred download without a new remote revision", async () => {
    const { peer, name } = await pendingNoteDownload();
    const restore = varyReadMtime(peer.vault, name, encode("other"));
    await peer.runtime.startAutoSync();
    await peer.runtime.drain();
    expect(await peer.store.getCursor()).toBe(1);
    expect(peer.device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", stage: "verify", check: "content",
    }));
    restore();
    await waitForAutomaticSync([peer.device], 2, 5000);
    expect(await peer.vault.adapter.readBytes(name)).toEqual(encode("second"));
    expect(peer.device.errors).toEqual([]);
  });

  it("defers an unstable scan, syncs its sibling and picks up the file on the next scan", async () => {
    const { runtime, vault, device, remote } = await setup();
    await vault.save(path, encode("waiting"));
    await vault.save("other.md", encode("ready"));
    const restore = varyListingMtime(vault, path);
    const first = await runtime.syncOnce(undefined);
    expect(first.complete).toBe(false);
    expect(first.scan).toMatchObject({ filesScanned: 2, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
    expect(device.errors).toEqual([]);
    expect(device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", path: "sample.png", stage: "scan", check: "listing",
    }));
    expect(device.notices.some(event => event.type === "retry_scheduled")).toBe(false);
    const peer = await setup(undefined, { remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.vault.adapter.exists(path)).toBe(false);
    expect(await peer.vault.adapter.readBytes("other.md")).toEqual(encode("ready"));
    restore();
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    await peer.runtime.pullOnlyOnce();
    expect(await peer.vault.adapter.readBytes(path)).toEqual(encode("waiting"));
  });

  it("syncs uploads and startup downloads when every stat reports a new ctime", async () => {
    const sender = await setup();
    const peer = await setup(undefined, { remote: sender.remote });
    for (const { vault } of [sender, peer]) {
      const storage = vault.plugin.app.vault.adapter;
      const stat = storage.stat.bind(storage);
      let clock = 100;
      storage.stat = async name => {
        const current = await stat(name);
        return current?.type === "file" ? { ...current, ctime: clock++ } : current;
      };
    }
    await sender.vault.save("note.md", encode("before"));
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    await peer.runtime.syncOnce(undefined);
    await peer.vault.refreshIndex(["note.md"]);
    await peer.runtime.reconcileOnce();
    await peer.close();

    await sender.vault.save("note.md", encode("updated"));
    await sender.vault.save(path, encode("new attachment"));
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    const next = await setup(undefined, peer);
    await next.runtime.startAutoSync();
    await next.runtime.drain();
    expect(await next.vault.adapter.readBytes("note.md")).toEqual(encode("updated"));
    expect(await next.vault.adapter.readBytes(path)).toEqual(encode("new attachment"));
    expect(await next.store.getCursor()).toBe(3);
    expect(sender.device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_reverified", path: "note.md", stage: "scan",
    }));
    expect(next.device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_reverified", path: "note.md", stage: "verify",
      expectedCtime: expect.any(Number), actualCtime: expect.any(Number), hashMatched: true,
    }));
    for (const { device } of [sender, peer, next]) {
      expect(device.errors).toEqual([]);
      expect(device.snapshots.some(event => event.type === "file_snapshot_changed")).toBe(false);
      expect(device.notices.some(event => event.type === "retry_scheduled")).toBe(false);
    }
  });

  it("uploads and downloads a note when only mtime changes during verification", async () => {
    let sender = await setup();
    const peer = await setup(undefined, { remote: sender.remote });
    const name = "note.md";
    await sender.vault.save(name, encode("first"));
    await sender.runtime.syncOnce(undefined);
    await peer.runtime.syncOnce(undefined);
    await peer.vault.refreshIndex([name]);
    await peer.runtime.reconcileOnce();

    await sender.vault.save(name, encode("second"));
    await sender.runtime.reconcileOnce();
    await sender.close();
    sender = await setup(undefined, sender);
    varyReadMtime(sender.vault, name);
    varyReadMtime(peer.vault, name);
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
    expect(await peer.vault.adapter.readBytes(name)).toEqual(encode("second"));
    expect(await peer.store.getCursor()).toBe(2);
    for (const { device } of [sender, peer]) {
      expect(device.errors).toEqual([]);
      if (device === sender.device) expect(device.snapshots).toEqual([]);
      else expect(device.snapshots).toContainEqual(expect.objectContaining({
        type: "file_snapshot_reverified", path: "note.md", stage: expect.stringMatching(/^(upload|verify)$/),
        expectedMtime: expect.any(Number), actualMtime: expect.any(Number), hashMatched: true,
      }));
      expect(device.snapshots.some(event => event.type === "file_snapshot_changed")).toBe(false);
      expect(device.notices.some(event => event.type === "retry_scheduled")).toBe(false);
    }
  });

  it("defers an unstable download without advancing past it and resumes after restart", async () => {
    const { sender, peer, name } = await pendingNoteDownload();
    await sender.vault.save("other.md", encode("other"));
    await sender.runtime.syncOnce(undefined);
    const adapter = peer.vault.adapter;
    const restore = varyReadMtime(peer.vault, name, encode("other"));
    await peer.runtime.syncOnce(undefined);
    expect(peer.device.errors).toEqual([]);
    expect(peer.device.snapshots).toContainEqual(expect.objectContaining({
      type: "file_snapshot_changed", path: "note.md", stage: "verify", check: "content",
    }));
    expect(await adapter.readBytes(name)).toEqual(encode("first"));
    expect(await adapter.readBytes("other.md")).toEqual(encode("other"));
    expect(await peer.store.getCursor()).toBe(1);
    restore();
    await peer.close();
    const next = await setup(undefined, peer);
    await next.runtime.syncOnce(undefined);
    expect(await adapter.readBytes(name)).toEqual(encode("second"));
    expect(await next.store.getCursor()).toBe(3);
  });

  it.each([...changes, "removal"])("rechecks %s while waiting for bytes", async change => {
    const { device, runtime, store, vault, content, budget, remote } = await setup();
    // Before the startup scan, V3 defers unknown modifications to recover offline moves.
    // Exercise a live watcher so the edit itself must record the new bytes.
    await runtime.reconcileOnce();
    await vault.save(path, new Uint8Array(3));
    const stat = await vault.adapter.statFile(path);
    const finish = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const busy = content.hashFile(budget.limit!, async () => {
      started.resolve();
      await finish.promise;
      return new Uint8Array(1);
    });
    await Promise.race([started.promise, busy]);
    const edit = device.change({ operation: "modify", path, file: {
      stat, currentStat: () => vault.adapter.statFile(path), readBytes: () => vault.adapter.readBytes(path),
    } });
    const changed = newBytes(change);
    try {
      await expect.poll(() => runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(0);
      expect(vault.reads).toEqual([]);
      if (change === "removal") await vault.remove(path);
      else await vault.save(path, changed, change === "replacement");
    } finally {
      finish.resolve();
      await busy;
    }
    if (change === "removal") {
      expect(await edit).toBe("ignored");
      expect(device.snapshots).toContainEqual(expect.objectContaining({
        type: "file_snapshot_changed", stage: "event", check: "missing",
      }));
      expect(vault.reads).toEqual([]);
      expect(await store.listDirtyEntries(10)).toEqual([]);
      return;
    }
    await edit;
    expect(vault.reads).toEqual([{ api: "adapter", size: changed.length }]);
    expect(await store.listDirtyEntries()).toMatchObject([{ hash: hash(changed), op: "upsert" }]);
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    await expectRemote(remote, path, changed);
  });

  it.each(changes)("rejects %s during a read and rescans the new file", async change => {
    const { runtime, vault, store } = await setup();
    await vault.save(path, new Uint8Array(3));
    const changed = newBytes(change);
    vault.duringNextRead(() => vault.save(path, changed, change === "replacement"));
    await runtime.reconcileOnce();
    expect(vault.reads.map(read => read.size)).toEqual([3, changed.length]);
    expect(await store.listDirtyEntries()).toMatchObject([{ hash: hash(changed), op: "upsert" }]);
  });

  it("does not infer a deletion if the file disappears during a scan", async () => {
    const { runtime, vault, store } = await setup();
    await vault.save(path, new Uint8Array(3));
    expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    await vault.save(path, new Uint8Array(4));
    vault.duringNextRead(() => vault.remove(path));
    expect(await runtime.reconcileOnce()).toMatchObject({ filesQueuedForDelete: 0, filesQueuedForUpsert: 0 });
    const [rows] = await store.readEntries(["all"]);
    expect(rows[0].pendingStatus).toBeUndefined();
    expect(rows).toMatchObject([{ baseRevision: 1, baseDeleted: false }]);
    expect(await store.listDirtyEntries(10)).toEqual([]);
  });

  it("never publishes bytes replaced during the restart scan", async () => {
    const initial = await setup();
    await initial.vault.save(path, new Uint8Array(3));
    await initial.runtime.reconcileOnce();
    await initial.close();
    const { runtime, vault, store, device } = await setup(undefined, initial);
    const changed = Uint8Array.of(1, 2, 3);
    vault.duringNextRead(() => vault.save(path, changed, true));
    const first = await runtime.syncOnce(undefined);
    expect(vault.reads[1].api).toBe("vault");
    if (!first.complete) {
      expect(device.network.uploads).toEqual([]);
      expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
      await runtime.reconcileOnce();
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
    }
    const [rows] = await store.readEntries(["all"]);
    expect(rows[0].pendingStatus).toBeUndefined();
    expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(changed) }]);
    expect(await vault.adapter.readBytes(path)).toEqual(changed);
  });

  if (protocol === "v2") {
    it("uses the Obsidian snapshot reader with a v2 byte-only budget", async () => {
      const { vault, runtime, store } = await setup("legacy");
      const bytes = new Uint8Array(3 * MiB).fill(65);
      await vault.save(path, bytes);
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      expect(vault.reads).toEqual([{ api: "vault", size: bytes.length }, { api: "adapter", size: bytes.length }]);
      expect(runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(8 * MiB + 3 * 33);
      expect(runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
      const [rows] = await store.readEntries(["all"]);
      expect(rows[0].pendingStatus).toBeUndefined();
      expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(bytes) }]);
    });
  } else {
    it("installs a large v2 envelope through the Obsidian adapter and checks the live file", async () => {
      const { seedLegacy } = await import("../legacy");
      const { remote, runtime, vault, store, budget } = await setup(4 * MiB);
      const bytes = new Uint8Array(10 * MiB).fill(74);
      await seedLegacy(baseUrl(), remote, { [path]: bytes });
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
      expect(vault.reads).toContainEqual({ api: "adapter", size: bytes.length });
      expect(hash(await vault.adapter.readBytes(path))).toBe(hash(bytes));
      const metrics = runtime.admissionMetrics()!;
      expect(metrics.peakExclusiveOverageBytes).toBeGreaterThan(0);
      expect(metrics.peakChargedBytes).toBe(budget.limit! + metrics.peakExclusiveOverageBytes);
      expect(metrics.peakLegacyOverageBytes).toBe(0);
    });

    it.each([3, 10 * MiB])("reconciles a missed same-length save during a %i-byte commit", async length => {
      const { device, runtime, store, vault } = await setup(4 * MiB);
      await vault.save(path, new Uint8Array(length).fill(1));
      const replacement = new Uint8Array(length).fill(2);
      await device.network.controls.during("commit",
        () => runtime.syncOnce(undefined),
        () => vault.save(path, replacement, true),
      );
      expect(device.errors).toEqual([]);
      await runtime.reconcileOnce();
      const [rows] = await store.readEntries(["all"]);
      const [pending] = await store.listDirtyEntries();
      expect(pending?.hash ?? rows[0].baseHash).toBe(hash(replacement));
      expect(await vault.adapter.readBytes(path)).toEqual(replacement);
    });
  }

  it("holds the grant until a cancelled read settles and discards the late result", async () => {
    const { runtime, store, vault, budget, content } = await setup();
    await vault.save(path, new Uint8Array(3));
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    vault.duringNextRead(() => {
      started.resolve();
      return finish.promise;
    });
    const scan = runtime.reconcileOnce();
    let reads = 0;
    let waiting: Promise<unknown> | undefined;
    try {
      await Promise.race([started.promise, scan]);
      runtime.stopTransfers();
      await expect(scan).rejects.toThrow(/cancelled/i);
      const waits = runtime.admissionMetrics()!.admissionWaits;
      waiting = content.hashFile(budget.limit!, async () => {
        reads++;
        return new Uint8Array(1);
      });
      await expect.poll(() => runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(waits);
      expect(reads).toBe(0);
    } finally {
      finish.resolve();
      await waiting;
    }
    expect(reads).toBe(1);
    expect(await store.listDirtyEntries(10)).toEqual([]);
    expect(await vault.adapter.exists(path)).toBe(true);
  });
}
