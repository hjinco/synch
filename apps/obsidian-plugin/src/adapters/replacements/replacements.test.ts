import { describe, expect, it, vi } from "bun:test";
import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES, shouldSyncPath } from "@synch/sync-runtime/rules";
import { createTestPlugin } from "../../test-support/test-plugin";
import { ObsidianSyncVaultAdapter } from "../vault-adapter";
import { checkCopy, digest, PROBES } from "./files";
import { ROOT } from "./host-files";
import { isInternalDelete, recentlyReplaced, recoverReplacements, replaceAttachment } from "./index";

const path = "Media/test.mp4";
const key = "synch.attachmentReplacements.v1";
const original = Uint8Array.of(1, 2, 3);
const incoming = Uint8Array.of(5, 6, 7, 8);
const edit = Uint8Array.of(9, 9, 9);

async function setup() {
  const plugin = createTestPlugin();
  const host = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
  const { app } = plugin;
  const storage = app.vault.adapter;
  await host.mkdir("Media");
  await host.writeBinary(path, original);
  const id = crypto.randomUUID();
  const source = ROOT + "/" + id + ".source";
  const stage = ROOT + "/" + id + ".incoming";
  const expected = await hashBytes(original);
  const target = await hashBytes(incoming);
  const replace = () => host.replaceAttachment(id, path, expected, target, incoming);
  const finish = () => host.finishReplacement(id);
  const copies = async () => Promise.all((await storage.list("Media")).files
    .filter(candidate => candidate.includes(".sync-conflict-")).map(candidate => host.readBytes(candidate)));
  const interrupt = async (phase: "prepared" | "publishing" | "installed") => {
    app.saveLocalStorage(key, [{ id, path, expected, target, phase, started: 1000 }]);
    await host.writeBinary(stage, incoming);
    await storage.rename(path, source);
  };
  return { plugin, app, host, storage, id, source, stage, expected, target, replace, finish, copies, interrupt };
}

describe("managed settings replacement", () => {
  it("restores a captured theme asset when the category is disabled before publication", async () => {
    const t = await setup();
    const dir = t.app.vault.configDir;
    await t.host.mkdir(dir);
    await t.host.mkdir(dir + "/themes");
    const asset = dir + "/themes/image.bin";
    await t.host.writeBinary(asset, original);
    let enabled = true;
    const rename = t.storage.rename.bind(t.storage);
    vi.spyOn(t.storage, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (from === asset) enabled = false;
    });
    expect(await replaceAttachment(t.app, t.id, asset, t.expected, t.target, incoming,
      undefined, original.length, { config: true, allowed: () => enabled })).toBe(false);
    expect(enabled).toBe(false);
    expect(await t.host.readBytes(asset)).toEqual(original);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("leaves a previous settings directory dormant while recovering an attachment", async () => {
    const t = await setup();
    await t.interrupt("prepared");
    const previous = {
      id: crypto.randomUUID(), path: ".previous/themes/image.bin", config: true,
      expected: t.expected, target: t.target, phase: "prepared", started: 1000,
    };
    t.app.saveLocalStorage(key, [...t.app.loadLocalStorage(key), previous]);
    const stat = vi.spyOn(t.storage, "stat");
    await recoverReplacements(t.app);
    expect(stat).not.toHaveBeenCalledWith(previous.path);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(t.app.loadLocalStorage(key)).toEqual([previous]);
  });

  it.each(["Workspace.json", "plugins/SYNCH/data.json", "themes/.git/config"])(
    "refuses private recovery paths even with a settings flag on %s", async relative => {
      const t = await setup();
      const record = {
        id: t.id, config: true, path: t.app.vault.configDir + "/" + relative,
        expected: t.expected, target: t.target, phase: "prepared", started: 1000,
      };
      t.app.saveLocalStorage(key, [record]);
      const read = vi.spyOn(t.storage, "readBinary");
      await expect(recoverReplacements(t.app)).rejects.toThrow("Invalid local attachment recovery record");
      expect(read).not.toHaveBeenCalled();
    },
  );
});

describe("attachment replacement", () => {
  it.each(["mtime", "ctime"])("checks attachment contents twice when only %s changes", async field => {
    const { storage, expected } = await setup();
    let clock = 10;
    vi.spyOn(storage, "stat").mockImplementation(async () => ({
      type: "file", size: original.length, mtime: 1, ctime: 2, [field]: ++clock,
    }));
    const read = vi.spyOn(storage, "readBinary");
    expect(await digest(storage, path, original.length)).toBe(expected);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce(original.slice().buffer).mockResolvedValueOnce(edit.slice().buffer);
    await expect(digest(storage, path, original.length)).rejects.toThrow("File changed during verification");
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each(["stage", "capture"])("respects folder exclusions changed during %s", async phase => {
    const t = await setup();
    const rules = { ...DEFAULT_SYNC_FILE_RULES, includeVideos: true, excludedFolders: [] as string[] };
    const host = new ObsidianSyncVaultAdapter(t.plugin, () => rules);
    const read = t.storage.readBinary.bind(t.storage);
    vi.spyOn(t.storage, "readBinary").mockImplementation(async name => {
      const bytes = await read(name);
      if (name === (phase === "stage" ? t.stage : t.source)) rules.excludedFolders = ["Media"];
      return bytes;
    });
    const rename = vi.spyOn(t.storage, "rename");
    expect(await host.replaceBinaryIfUnchanged(path, t.expected, incoming, t.id, original.length)).toBe(false);
    expect(rules.excludedFolders).toEqual(["Media"]);
    if (phase === "stage") expect(rename).not.toHaveBeenCalledWith(path, t.source);
    expect(await host.readBytes(path)).toEqual(original);
    expect(await host.interruptedWriteSize()).toBeNull();
  });

  it("keeps the original connection signal while hashing a replacement", async () => {
    const t = await setup();
    const controller = new AbortController();
    const host = new ObsidianSyncVaultAdapter(t.plugin, () => ({ ...DEFAULT_SYNC_FILE_RULES, includeVideos: true }),
      () => controller.signal.aborted ? null : controller.signal);
    const replacement = host.replaceBinaryIfUnchanged(path, t.expected, incoming, t.id, original.length);
    controller.abort();
    expect(await replacement).toBe(false);
    expect(await host.readBytes(path)).toEqual(original);
    expect(await host.interruptedWriteSize()).toBeNull();
  });

  it("prices private files again after a recovery read exceeds its limit", async () => {
    const t = await setup();
    expect(await t.host.interruptedWriteSize()).toBeNull();
    await t.interrupt("prepared");
    const read = vi.spyOn(t.storage, "readBinary");
    expect(await t.host.interruptedWriteSize()).toBe(incoming.length);
    expect(read).not.toHaveBeenCalled();
    await expect(t.host.recoverInterruptedWrites(original.length - 1)).rejects.toThrow();
    expect(read).not.toHaveBeenCalledWith(t.source);
    expect(t.app.loadLocalStorage(key)).not.toBeNull();
    await t.host.recoverInterruptedWrites(incoming.length);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("leaves a growing original in place without reading it over the admitted size", async () => {
    const t = await setup();
    const read = vi.spyOn(t.storage, "readBinary");
    const move = vi.spyOn(t.storage, "rename");
    const grown = new Uint8Array(original.length + 1);
    await t.host.writeBinary(path, grown);
    expect(await t.host.replaceAttachment(t.id, path, t.expected, t.target, incoming, original.length)).toBe(false);
    expect(read).not.toHaveBeenCalledWith(path);
    expect(move).not.toHaveBeenCalledWith(path, t.source);
    expect(await t.host.readBytes(path)).toEqual(grown);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("defers rollback if the captured original grows beyond both admitted files", async () => {
    const t = await setup();
    const grown = new Uint8Array(incoming.length + 1).fill(9);
    const rename = t.storage.rename.bind(t.storage);
    vi.spyOn(t.storage, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === t.source) await t.host.writeBinary(to, grown);
    });
    const read = vi.spyOn(t.storage, "readBinary");
    await expect(t.host.replaceAttachment(t.id, path, t.expected, t.target, incoming, original.length))
      .rejects.toThrow("File changed");
    expect(read).not.toHaveBeenCalledWith(t.source);
    expect(await t.host.interruptedWriteSize()).toBe(grown.length);
    await t.host.recoverInterruptedWrites(grown.length);
    expect(await t.host.readBytes(path)).toEqual(grown);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("keeps an oversized stage from a previous target for separately priced recovery", async () => {
    const t = await setup();
    const grown = new Uint8Array(incoming.length + 1).fill(9);
    await t.host.writeBinary(t.stage, grown);
    t.app.saveLocalStorage(key, [{
      id: t.id, path, expected: t.expected, target: await hashBytes(grown), phase: "staging", started: 1000,
    }]);
    const read = vi.spyOn(t.storage, "readBinary");
    await expect(t.host.replaceAttachment(t.id, path, t.expected, t.target, incoming, original.length))
      .rejects.toThrow("File changed");
    expect(read).not.toHaveBeenCalledWith(t.stage);
    expect(await t.host.interruptedWriteSize()).toBe(grown.length);
    await t.host.recoverInterruptedWrites(grown.length);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("prices a staging retry independently of a larger unrelated live edit", async () => {
    const t = await setup();
    await t.host.writeBinary(t.stage, incoming);
    await t.host.writeBinary(path, new Uint8Array(1024));
    t.app.saveLocalStorage(key, [{
      id: t.id, path, expected: t.expected, target: t.target, phase: "staging", started: 1000,
    }]);
    expect(await t.host.interruptedWriteSize()).toBe(incoming.length);
    const read = vi.spyOn(t.storage, "readBinary");
    await t.host.recoverInterruptedWrites(incoming.length);
    expect(read).not.toHaveBeenCalledWith(path);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("isolates an oversized partial stage when a new target supersedes it", async () => {
    const t = await setup();
    const partial = new Uint8Array(incoming.length + 1).fill(9);
    await t.host.writeBinary(t.stage, partial);
    t.app.saveLocalStorage(key, [{
      id: t.id, path, expected: t.expected, target: await hashBytes(new Uint8Array(10)), phase: "staging", started: 1000,
    }]);
    await t.host.recoverInterruptedWrites(partial.length);
    const read = vi.spyOn(t.storage, "readBinary");
    const next = crypto.randomUUID();
    expect(await t.host.replaceAttachment(next, path, t.expected, t.target, incoming, original.length)).toBe(true);
    await t.host.finishReplacement(next);
    expect(read).not.toHaveBeenCalledWith(t.stage);
    expect(await t.host.readBytes(t.stage)).toEqual(partial);
    expect(await t.host.readBytes(path)).toEqual(incoming);
    expect(await t.host.interruptedWriteSize()).toBeNull();
  });

  it("keeps a larger save to a captured file for recovery without reading it past the cleanup grant", async () => {
    const t = await setup();
    expect(await t.replace()).toBe(true);
    const grown = new Uint8Array(incoming.length + 1);
    await t.host.writeBinary(t.source, grown);
    const read = vi.spyOn(t.storage, "readBinary");
    await expect(t.host.finishReplacement(t.id, incoming.length)).rejects.toThrow("File changed");
    expect(read).not.toHaveBeenCalledWith(t.source);
    expect(await t.host.readBytes(t.source)).toEqual(grown);
    expect(await t.host.readBytes(path)).toEqual(incoming);
    await recoverReplacements(t.app);
    expect(await t.copies()).toEqual([grown]);
  });

  it("keeps the original until database commit and never writes bytes to the live name", async () => {
    const t = await setup();
    const writes = vi.spyOn(t.storage, "writeBinary");
    const move = vi.spyOn(t.storage, "rename");
    expect(await t.replace()).toBe(true);
    expect(move).toHaveBeenCalledWith(path, t.source);
    expect(writes.mock.calls.every(([name]) => name.startsWith(".synch/"))).toBe(true);
    expect(await t.host.readBytes(t.source)).toEqual(original);
    expect(await t.host.readBytes(path)).toEqual(incoming);
    expect(t.app.loadLocalStorage(key)).toEqual([{
      id: t.id, path, expected: t.expected, target: t.target, phase: "installed", started: expect.any(Number),
    }]);
    expect(recentlyReplaced(t.app, path)).toBe(true);
    await t.finish();
    await t.finish();
    expect(t.app.loadLocalStorage(key)).toBeNull();
    expect((await t.storage.list(ROOT)).files).toEqual([]);
    expect(await t.copies()).toEqual([]);
    expect(await isInternalDelete(t.app, path)).toBe(true);
    await t.host.remove(path);
    expect(await isInternalDelete(t.app, path)).toBe(false);
  });

  it("restores a save that lands in the gap after the last engine hash", async () => {
    const t = await setup();
    const rename = t.storage.rename.bind(t.storage);
    vi.spyOn(t.storage, "rename").mockImplementationOnce(async (from, to) => {
      await t.host.writeBinary(path, edit);
      await rename(from, to);
    });
    expect(await t.replace()).toBe(false);
    expect(await t.host.readBytes(path)).toEqual(edit);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("preserves a save that claims the vacated destination", async () => {
    const t = await setup();
    const copy = t.storage.copy.bind(t.storage);
    vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
      if (from === t.stage) await t.host.writeBinary(path, edit);
      await copy(from, to);
    });
    expect(await t.replace()).toBe(false);
    expect(await t.host.readBytes(path)).toEqual(edit);
    expect(await t.copies()).toEqual([original]);
  });

  it("preserves a save through an open handle while the incoming file is being removed", async () => {
    const t = await setup();
    expect(await t.replace()).toBe(true);
    const remove = t.storage.remove.bind(t.storage);
    vi.spyOn(t.storage, "remove").mockImplementation(async name => {
      if (name === t.stage) await t.host.writeBinary(t.source, edit);
      await remove(name);
    });
    await t.finish();
    expect(await t.host.readBytes(path)).toEqual(incoming);
    expect(await t.copies()).toEqual([edit]);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("skips an unrelated larger conflict copy without reading it during offline recovery", async () => {
    const t = await setup();
    await t.replace();
    await t.host.writeBinary(t.source, edit);
    const remove = t.storage.remove.bind(t.storage);
    const failure = vi.spyOn(t.storage, "remove").mockImplementation(async name => {
      if (name === t.source) throw new Error("interrupted");
      await remove(name);
    });
    await expect(t.finish()).rejects.toThrow("interrupted");
    failure.mockRestore();
    const occupied = (await t.storage.list("Media")).files.find(name => name.includes(".sync-conflict-"))!;
    const larger = new Uint8Array(100);
    await t.host.writeBinary(occupied, larger);
    const read = vi.spyOn(t.storage, "readBinary");
    await t.host.recoverInterruptedWrites();
    expect(read).not.toHaveBeenCalledWith(occupied);
    expect(await t.copies()).toEqual(expect.arrayContaining([edit, larger]));
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("keeps a late edit to the moved file and replays cleanup without duplicates", async () => {
    const t = await setup();
    await t.replace();
    await t.host.writeBinary(t.source, edit);
    const remove = t.storage.remove.bind(t.storage);
    const failure = vi.spyOn(t.storage, "remove").mockImplementation(async name => {
      if (name === t.source) throw new Error("interrupted");
      await remove(name);
    });
    await expect(t.finish()).rejects.toThrow("interrupted");
    expect(await t.copies()).toEqual([edit]);
    failure.mockRestore();
    await t.host.recoverInterruptedWrites();
    await t.host.recoverInterruptedWrites();
    expect(await t.host.readBytes(path)).toEqual(incoming);
    expect(await t.copies()).toEqual([edit]);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("recovers a missing source offline and honors a deletion after publication", async () => {
    for (const phase of ["prepared", "publishing", "installed"] as const) {
      const t = await setup();
      await t.interrupt(phase);
      await recoverReplacements(t.app);
      await recoverReplacements(t.app);
      expect(await digest(t.storage, path)).toBe(phase === "installed" ? null : t.expected);
      expect(t.app.loadLocalStorage(key)).toBeNull();
    }
  });

  it("protects a possible user edit even when it looks like a truncated copy", async () => {
    const t = await setup();
    await t.interrupt("publishing");
    await t.host.writeBinary(path, incoming.slice(0, 2));
    await t.host.recoverInterruptedWrites();
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.copies()).toEqual([incoming.slice(0, 2)]);
  });

  it("can retry after disk exhaustion during both copy and rollback", async () => {
    const t = await setup();
    const copy = t.storage.copy.bind(t.storage);
    const full = vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
      if (to !== path) return copy(from, to);
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    await expect(t.replace()).rejects.toThrow("full");
    expect(await t.host.readBytes(t.source)).toEqual(original);
    expect(await t.storage.exists(t.stage)).toBe(false);
    expect(t.app.loadLocalStorage(key)).not.toBeNull();
    expect(await isInternalDelete(t.app, path)).toBe(true);
    full.mockRestore();
    await recoverReplacements(t.app);
    expect(await t.host.readBytes(path)).toEqual(original);
  });

  it("repairs an interrupted rollback without deleting ambiguous bytes", async () => {
    const t = await setup();
    await t.interrupt("prepared");
    const copy = t.storage.copy.bind(t.storage);
    const fail = vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
      if (to !== path) return copy(from, to);
      await t.host.writeBinary(path, original.slice(0, 1));
      throw new Error("rollback interrupted");
    });
    await expect(t.host.recoverInterruptedWrites()).rejects.toThrow("rollback interrupted");
    expect(await t.host.readBytes(t.source)).toEqual(original);
    fail.mockRestore();
    await t.host.recoverInterruptedWrites();
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.copies()).toEqual([original.slice(0, 1)]);
    expect((await t.storage.list(ROOT)).files).toEqual([]);
  });

  it("reuses the verified download for immediate rollback of a partial publication", async () => {
    const t = await setup();
    const copy = t.storage.copy.bind(t.storage);
    const read = vi.spyOn(t.storage, "readBinary");
    vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
      if (from !== t.stage) return copy(from, to);
      read.mockClear();
      await t.host.writeBinary(to, incoming.slice(0, 2));
      throw new Error("interrupted");
    });
    await expect(t.host.replaceAttachment(t.id, path, t.expected, t.target, incoming, original.length))
      .rejects.toThrow("interrupted");
    // Verify the stage once before comparison and once before removal.
    expect(read.mock.calls.filter(([name]) => name === t.stage)).toHaveLength(2);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.copies()).toEqual([incoming.slice(0, 2)]);
  });

  it("restores the original when publication and rollback both leave partial files", async () => {
    const t = await setup();
    await t.interrupt("publishing");
    const downloadPrefix = incoming.slice(0, 2);
    const restorePrefix = original.slice(0, 1);
    await t.host.writeBinary(path, downloadPrefix);
    const copy = t.storage.copy.bind(t.storage);
    const failure = vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
      if (to !== path) return copy(from, to);
      await t.host.writeBinary(path, restorePrefix);
      throw new Error("rollback interrupted");
    });
    await expect(t.host.recoverInterruptedWrites()).rejects.toThrow("rollback interrupted");
    failure.mockRestore();
    await t.host.recoverInterruptedWrites();
    await t.host.recoverInterruptedWrites();
    expect(await t.host.readBytes(path)).toEqual(original);
    const copies = await t.copies();
    expect(copies).toHaveLength(2);
    expect(copies).toEqual(expect.arrayContaining([downloadPrefix, restorePrefix]));
    expect((await t.storage.list(ROOT)).files).toEqual([]);
  });

  it("restores an interrupted capture when the connection changes", async () => {
    const t = await setup();
    const controller = new AbortController();
    const rename = t.storage.rename.bind(t.storage);
    vi.spyOn(t.storage, "rename").mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      controller.abort();
    });
    expect(await replaceAttachment(t.app, t.id, path, t.expected, t.target, incoming, controller.signal)).toBe(false);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect((await t.storage.list(ROOT)).files).toEqual([]);
  });

  it("keeps a folder at the live name and recovers the displaced file beside it", async () => {
    const t = await setup();
    await t.interrupt("publishing");
    await t.host.mkdir(path);
    await t.host.writeBinary(path + "/child", edit);
    await recoverReplacements(t.app);
    await recoverReplacements(t.app);
    expect(await t.host.readBytes(path + "/child")).toEqual(edit);
    expect(await t.copies()).toEqual([original]);
    expect(await t.storage.exists(t.source)).toBe(false);
    expect(await t.storage.exists(t.stage)).toBe(false);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("cleans a verified prefix left by a failed staging write", async () => {
    const t = await setup();
    const write = t.storage.writeBinary.bind(t.storage);
    vi.spyOn(t.storage, "writeBinary").mockImplementation(async (name, bytes) => {
      if (name !== t.stage) return write(name, bytes);
      await write(name, bytes.slice(0, 2));
      throw new Error("disk full");
    });
    await expect(t.replace()).rejects.toThrow("disk full");
    expect(await t.storage.exists(t.stage)).toBe(false);
    expect(t.app.loadLocalStorage(key)).toBeNull();
    expect(await t.host.readBytes(path)).toEqual(original);
  });

  it("reclaims a partial stage after a restart when the verified download is available again", async () => {
    const t = await setup();
    await t.host.writeBinary(t.stage, incoming.slice(0, 2));
    t.app.saveLocalStorage(key, [{
      id: t.id, path, expected: t.expected, target: t.target, phase: "staging", started: 1000,
    }]);
    await recoverReplacements(t.app);
    expect(await t.storage.exists(t.stage)).toBe(true);
    const retry = crypto.randomUUID();
    expect(await t.host.replaceAttachment(retry, path, t.expected, t.target, incoming)).toBe(true);
    expect(await t.storage.exists(t.stage)).toBe(false);
    await t.host.finishReplacement(retry);
    expect(await t.host.readBytes(path)).toEqual(incoming);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it.each([
    { revision: "same", next: incoming, unknown: edit },
    { revision: "newer", next: edit, unknown: incoming.slice(0, 2) },
  ])("retries the $revision revision without deleting an unverified old stage", async ({ next, unknown }) => {
    const t = await setup();
    await t.host.writeBinary(t.stage, unknown);
    t.app.saveLocalStorage(key, [{
      id: t.id, path, expected: t.expected, target: t.target, phase: "staging", started: 1000,
    }]);
    await recoverReplacements(t.app);
    const retry = crypto.randomUUID();
    expect(await t.host.replaceAttachment(retry, path, t.expected, await hashBytes(next), next)).toBe(true);
    await t.host.finishReplacement(retry);
    await recoverReplacements(t.app);
    expect(await t.host.readBytes(path)).toEqual(next);
    expect(await t.host.readBytes(t.stage)).toEqual(unknown);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("keeps the staging record when ownership cannot be verified", async () => {
    const t = await setup();
    const write = t.storage.writeBinary.bind(t.storage);
    vi.spyOn(t.storage, "writeBinary").mockImplementation(async (name, bytes) => {
      if (name !== t.stage) return write(name, bytes);
      await write(name, edit.slice().buffer);
      throw new Error("disk full");
    });
    await expect(t.replace()).rejects.toThrow("disk full");
    await recoverReplacements(t.app);
    expect(await t.host.readBytes(t.stage)).toEqual(edit);
    expect(t.app.loadLocalStorage(key)).toMatchObject([{ id: t.id, phase: "staging" }]);
    await t.storage.remove(t.stage);
    await recoverReplacements(t.app);
    expect(t.app.loadLocalStorage(key)).toBeNull();
  });

  it("does not claim a foreign source that appeared while staging", async () => {
    const t = await setup();
    const write = t.storage.writeBinary.bind(t.storage);
    vi.spyOn(t.storage, "writeBinary").mockImplementation(async (name, bytes) => {
      await write(name, bytes);
      if (name === t.stage) await write(t.source, edit.slice().buffer);
    });
    await expect(t.replace()).rejects.toThrow("Capture path in use");
    expect(await t.host.readBytes(t.source)).toEqual(edit);
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.copies()).toEqual([]);
  });

  it("does not move the original when a file occupies the staging directory", async () => {
    const t = await setup();
    await t.host.writeBinary(ROOT, edit);
    const rename = vi.spyOn(t.storage, "rename");
    await expect(t.replace()).rejects.toThrow("Cannot use the replacement directory");
    expect(rename).not.toHaveBeenCalled();
    expect(await t.host.readBytes(path)).toEqual(original);
    expect(await t.host.readBytes(ROOT)).toEqual(edit);
  });

  it("does not capture when no-clobber copy or durable intent storage is unavailable", async () => {
    for (const broken of ["copy", "EEXIST", "ENOTSUP", "storage"]) {
      const t = await setup();
      if (broken === "copy") vi.spyOn(t.storage, "copy").mockImplementation(async (from, to) => {
        await t.host.writeBinary(to, await t.host.readBytes(from));
      });
      else if (broken !== "storage") {
        vi.spyOn(t.storage, "copy").mockRejectedValue(Object.assign(new Error("unsupported"), { code: broken }));
      } else vi.spyOn(t.app, "saveLocalStorage").mockImplementation(() => {});
      const rename = vi.spyOn(t.storage, "rename");
      await expect(t.replace()).rejects.toThrow();
      const conditional = t.host.replaceBinaryIfUnchanged(path, t.expected, incoming, t.id, original.length);
      if (broken === "storage") await expect(conditional).rejects.toThrow();
      else {
        expect(await conditional).toBe(false);
        const to = "Media/renamed.mp4";
        expect(await t.host.moveVerifiedFile(path, to, t.expected, original.length, t.id)).toBe(false);
        expect(await t.host.moveVerifiedFile(path, null, t.expected, original.length, t.id)).toBe(false);
        expect(await t.host.writeBytesIfAbsent(to, incoming, t.id)).toBe(false);
        expect(await t.storage.exists(to)).toBe(false);
      }
      expect(rename).not.toHaveBeenCalled();
      expect(await t.host.readBytes(path)).toEqual(original);
    }
  });

  it("rejects invalid or protected recovery paths without reading the staged file", async () => {
    const t = await setup();
    const read = vi.spyOn(t.storage, "readBinary");
    for (const invalid of ["../outside", ".SYNCH/test.mp4", ".test-config/plugins/synch/data.json", "/absolute"]) {
      t.app.saveLocalStorage(key, [{
        id: t.id, path: invalid, expected: t.expected, target: t.target, phase: "prepared", started: 123,
      }]);
      await expect(t.host.recoverInterruptedWrites()).rejects.toThrow("Invalid local");
    }
    expect(read).not.toHaveBeenCalled();
    expect(shouldSyncPath(".SYNCH/source.bin", {
      ...DEFAULT_SYNC_FILE_RULES, includeOtherFiles: true, includedHiddenFolders: [".SYNCH"],
    })).toBe(false);
  });

  it("checks copy support without touching a pending replacement", async () => {
    const t = await setup();
    await t.interrupt("prepared");
    const before = t.app.loadLocalStorage(key);
    const read = vi.spyOn(t.storage, "readBinary");
    expect(await checkCopy(t.storage)).toBe("protected");
    expect(read.mock.calls.every(([p]) => p.startsWith(PROBES + "/"))).toBe(true);
    expect((await t.storage.list(PROBES)).files).toEqual([]);
    expect(t.app.loadLocalStorage(key)).toEqual(before);
    expect(await t.host.readBytes(t.source)).toEqual(original);
  });
});

it("retires a protected displacement capture only after verified publication", async () => {
  const t = await setup();
  const operation = t.id + "-0";
  const to = "Media/other.mp4";
  const duplicate = "Media/fresh.mp4";
  expect(await t.host.hasMoveCapture(operation)).toBe(false);
  expect(await t.host.moveVerifiedFile(path, to, t.expected, original.length, operation)).toBe(true);
  expect(await t.host.hasMoveCapture(operation)).toBe(false);
  expect(await t.host.readBytes(to)).toEqual(original);
  const saved = (await t.storage.list(".trash")).files.find(name => name.startsWith(".trash/synch-restored-"));
  expect(saved).toBeDefined();
  expect(await t.host.readBytes(saved!)).toEqual(original);
  await t.host.writeBinary(to, edit);
  expect(await t.host.moveVerifiedFile(path, duplicate, t.expected, original.length, operation)).toBe(false);
  expect(await t.host.exists(duplicate)).toBe(false);
  expect(await t.host.readBytes(to)).toEqual(edit);
});
