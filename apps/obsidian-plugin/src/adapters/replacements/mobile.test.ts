import { afterEach, expect, it, vi } from "bun:test";
import { Platform } from "obsidian";
import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { createTestPlugin } from "../../test-support/test-plugin";
import { ObsidianSyncVaultAdapter } from "../vault-adapter";
import { ROOT, supportsProtectedCopy, writeMode } from "./host-files";

const original = { ...Platform };
afterEach(() => {
  Object.assign(Platform, original);
});

function setup(mobile = true) {
  Object.assign(Platform, { isMobileApp: mobile });
  const plugin = createTestPlugin();
  const storage = plugin.app.vault.adapter;
  const copy = vi.spyOn(storage, "copy").mockImplementation(async (from, to) => {
    await storage.writeBinary(to, await storage.readBinary(from));
  });
  const controller = new AbortController();
  const vault = new ObsidianSyncVaultAdapter(
    plugin,
    () => DEFAULT_SYNC_FILE_RULES,
    () => controller.signal,
  );
  return { plugin, storage, vault, copy, controller };
}

const path = "file.png";
const base = Uint8Array.of(1, 2);
const next = Uint8Array.of(3, 4, 5);
const id = crypto.randomUUID();

it("uses direct creates and journaled replacements on a mobile adapter that overwrites an occupied file", async () => {
  const desktop = setup(false);
  expect(await desktop.vault.writeBytesIfAbsent(path, base, id)).toBe(false);
  expect(await desktop.vault.exists(path)).toBe(false);
  const { storage, vault, copy } = setup();
  expect(await supportsProtectedCopy(storage)).toBe(false);
  expect(await writeMode(storage)).toBe("direct");
  const writes = vi.spyOn(storage, "writeBinary");
  expect(await vault.writeBytesIfAbsent(path, base, id)).toBe(true);
  expect(
    await vault.replaceBinaryIfUnchanged(path, await hashBytes(base), next, id, base.length),
  ).toBe(true);
  expect(writes.mock.calls.map(([name]) => name)).toEqual([
    path,
    ROOT + "/" + id + ".incoming",
    path,
  ]);
  expect(await vault.readBytes(path)).toEqual(next);
  expect((await storage.list(ROOT)).files).toEqual([]);
  expect(await vault.interruptedWriteSize()).toBeNull();
  expect(copy).toHaveBeenCalledTimes(3);
});

it("preserves a concurrent save at the original path during mobile attachment replacement", async () => {
  const { vault, storage } = setup();
  await writeMode(storage);
  await vault.writeBinary(path, base);
  const edited = Uint8Array.of(9, 8);
  const rename = storage.rename.bind(storage);
  vi.spyOn(storage, "rename").mockImplementationOnce(async (from, to) => {
    await rename(from, to);
    await vault.writeBinary(path, edited);
  });
  expect(
    await vault.replaceBinaryIfUnchanged(path, await hashBytes(base), next, id, base.length),
  ).toBe(false);
  expect(await vault.readBytes(path)).toEqual(edited);
  const conflicts = (await storage.list("")).files.filter((name) =>
    name.includes(".sync-conflict-"),
  );
  expect(conflicts).toHaveLength(1);
  expect(await vault.readBytes(conflicts[0]!)).toEqual(base);
  expect(await vault.interruptedWriteSize()).toBeNull();
});

it("recovers the original attachment after a partial mobile copy", async () => {
  const { vault, storage, copy } = setup();
  await writeMode(storage);
  await vault.writeBinary(path, base);
  copy.mockImplementationOnce(async (_from, to) => {
    await storage.writeBinary(to, next.slice(0, 1).buffer);
    throw new Error("disk full");
  });
  await expect(
    vault.replaceBinaryIfUnchanged(path, await hashBytes(base), next, id, base.length),
  ).rejects.toThrow("disk full");
  expect(await vault.readBytes(path)).toEqual(base);
  expect(await vault.interruptedWriteSize()).toBeNull();
});

it("preserves an edit on replacement and deletion even when mtime varies and both reads agree", async () => {
  const { storage, vault } = setup();
  const edited = Uint8Array.of(9, 8);
  const expected = await hashBytes(base);
  await vault.writeBinary(path, edited);
  expect(await writeMode(storage)).toBe("direct");
  const stat = storage.stat.bind(storage);
  let clock = 100;
  vi.spyOn(storage, "stat").mockImplementation(async (name) => {
    const current = await stat(name);
    return current && name === path ? { ...current, mtime: clock++ } : current;
  });
  const read = vi.spyOn(storage, "readBinary");
  expect(await vault.replaceBinaryIfUnchanged(path, expected, next, id, base.length)).toBe(false);
  expect(await vault.moveVerifiedFile(path, null, expected, base.length, id)).toBe(false);
  expect(read.mock.calls.filter(([name]) => name === path)).toHaveLength(4);
  expect(await vault.readBytes(path)).toEqual(edited);
});

it("keeps protected mobile copies enabled and retries transient probe errors", async () => {
  const { storage, vault, copy } = setup();
  copy.mockRejectedValueOnce(new Error("offline"));
  await expect(vault.writeBytesIfAbsent(path, base, id)).rejects.toThrow("offline");
  expect(await vault.exists(path)).toBe(false);
  copy.mockRestore();
  expect(await writeMode(storage)).toBe("protected");
  expect(await vault.writeVerifiedBytesIfAbsent(path, base, await hashBytes(base))).toBeUndefined();
  expect(await vault.exists(path)).toBe(false);
  expect(await vault.writeBytesIfAbsent(path, base, id)).toBe(true);
});

it("checks the bytes on disk against the remote digest and leaves a racing save intact", async () => {
  const { vault, storage } = setup();
  await writeMode(storage);
  const hash = await hashBytes(base);
  const edited = Uint8Array.of(9, 8);
  const write = storage.writeBinary.bind(storage);
  vi.spyOn(storage, "writeBinary").mockImplementationOnce(async (name, bytes) => {
    await write(name, bytes);
    await write(name, edited.buffer);
  });
  expect(await vault.writeVerifiedBytesIfAbsent(path, base, hash)).toBe(false);
  expect(await vault.writeVerifiedBytesIfAbsent(path, base, hash)).toBe(false);
  expect(await vault.readBytes(path)).toEqual(edited);
  expect(await vault.writeVerifiedBytesIfAbsent("new.md", base, hash)).toBe(true);
  expect(await vault.readBytes("new.md")).toEqual(base);
  expect(await vault.writeVerifiedBytesIfAbsent(".synch/private", base, hash)).toBe(false);
});

it("does not infer direct write support from an unavailable copy", async () => {
  const { vault, copy } = setup();
  copy.mockRejectedValueOnce(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
  expect(await vault.writeBytesIfAbsent(path, base, id)).toBe(false);
  expect(await vault.exists(path)).toBe(false);
});

it("rejects a damaged collision probe instead of treating it as a complete overwrite", async () => {
  const { storage, vault, copy } = setup();
  copy.mockImplementation(async (from, to) => {
    const source = await storage.readBinary(from);
    await storage.writeBinary(to, (await storage.exists(to)) ? source.slice(0, 1) : source);
  });
  expect(await writeMode(storage)).toBe("unsupported");
  expect(await vault.writeBytesIfAbsent(path, base, id)).toBe(false);
  expect(await vault.exists(path)).toBe(false);
});

it("leaves existing recovery records in control of their paths", async () => {
  const { plugin, vault } = setup();
  const key = "synch.attachmentReplacements.v1";
  const pending = [
    {
      id,
      path,
      phase: "prepared",
      started: 123,
      expected: await hashBytes(base),
      target: await hashBytes(next),
    },
  ];
  plugin.app.saveLocalStorage(key, pending);
  expect(await vault.writeBytesIfAbsent(path, next, id)).toBe(false);
  expect(await vault.exists(path)).toBe(false);
  expect(plugin.app.loadLocalStorage(key)).toEqual(pending);
});

it("serializes competing creates and rejects stale, oversized, protected and cancelled writes", async () => {
  const { vault, controller } = setup();
  const attempts = await Promise.all(
    [base, next].map((data) => vault.writeBytesIfAbsent(path, data, crypto.randomUUID())),
  );
  expect(attempts).toEqual([true, false]);
  expect(
    await vault.replaceBinaryIfUnchanged(path, await hashBytes(next), next, id, base.length),
  ).toBe(false);
  expect(await vault.replaceBinaryIfUnchanged(path, await hashBytes(base), next, id, 1)).toBe(
    false,
  );
  expect(await vault.writeBytesIfAbsent(".synch/private", next, id)).toBe(false);
  expect(await vault.writeBytesIfAbsent(".test-config/app.json", next, id)).toBe(false);
  controller.abort();
  expect(await vault.writeBytesIfAbsent("other.png", next, id)).toBe(false);
  expect(
    await vault.replaceBinaryIfUnchanged(path, await hashBytes(base), next, id, base.length),
  ).toBe(false);
  expect(await vault.readBytes(path)).toEqual(base);
});

it("lets other creates finish during readback and waits for verification before recovery across reloads", async () => {
  const { plugin, vault, storage } = setup();
  await writeMode(storage);
  const reloaded = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const read = storage.readBinary.bind(storage);
  vi.spyOn(storage, "readBinary").mockImplementation(async (name) => {
    if (name === "first.md") {
      started.resolve();
      await resume.promise;
      throw new Error("read failed");
    }
    return read(name);
  });
  const first = expect(vault.writeBytesIfAbsent("first.md", base, id)).rejects.toThrow(
    "read failed",
  );
  await started.promise;
  expect(await reloaded.writeBytesIfAbsent("other.md", next, crypto.randomUUID())).toBe(true);
  let recovered = false;
  const recovery = reloaded.interruptedWriteSize().then(() => {
    recovered = true;
  });
  const later = vault.writeBytesIfAbsent("after.md", next, crypto.randomUUID());
  expect(await vault.readBytes("other.md")).toEqual(next);
  expect(await vault.exists("after.md")).toBe(false);
  expect(recovered).toBe(false);
  resume.resolve();
  await Promise.all([first, recovery]);
  expect(recovered).toBe(true);
  expect(await later).toBe(true);
});

it("keeps both names of a case-folded destination from passing the absence check", async () => {
  const { vault, storage } = setup();
  await writeMode(storage);
  const name = "Straße.md";
  const alias = "STRASSE.md";
  const canonical = (path: string) => (path === alias ? name : path);
  const exists = storage.exists.bind(storage);
  const write = storage.writeBinary.bind(storage);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(storage, "exists").mockImplementation((path) => exists(canonical(path)));
  const writes = vi.spyOn(storage, "writeBinary").mockImplementation(async (path, bytes) => {
    if (path === name) {
      started.resolve();
      await resume.promise;
    }
    await write(canonical(path), bytes);
  });
  const first = vault.writeVerifiedBytesIfAbsent(name, base, await hashBytes(base));
  await started.promise;
  const second = vault.writeVerifiedBytesIfAbsent(alias, next, await hashBytes(next));
  // Finish queued microtasks before completing the pending native write.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  resume.resolve();
  expect(await Promise.all([first, second])).toEqual([true, false]);
  expect(writes.mock.calls.map(([path]) => path)).toEqual([name]);
  expect(await vault.readBytes(name)).toEqual(base);
});

it.each(["FILE.png", "file.png/child.md"])(
  "rechecks cancellation before creating a competing path %s",
  async (competing) => {
    const { vault, storage, controller } = setup();
    await writeMode(storage);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = storage.writeBinary.bind(storage);
    const writes = vi.spyOn(storage, "writeBinary").mockImplementationOnce(async (name, bytes) => {
      started.resolve();
      await resume.promise;
      await write(name, bytes);
    });
    const first = vault.writeBytesIfAbsent(path, base, id);
    await started.promise;
    const second = vault.writeBytesIfAbsent(competing, next, crypto.randomUUID());
    controller.abort();
    resume.resolve();
    expect(await Promise.all([first, second])).toEqual([true, false]);
    expect(writes.mock.calls.map(([name]) => name)).toEqual([path]);
  },
);

it("detects short writes and surfaces I/O errors without deleting the destination", async () => {
  const { vault, storage } = setup();
  await writeMode(storage);
  const write = storage.writeBinary.bind(storage);
  vi.spyOn(storage, "writeBinary")
    .mockImplementationOnce((name, bytes) => write(name, bytes.slice(0, 1)))
    .mockRejectedValueOnce(new Error("disk full"));
  expect(await vault.writeBytesIfAbsent(path, next, id)).toBe(false);
  expect(await vault.readBytes(path)).toEqual(next.slice(0, 1));
  await expect(vault.writeBytesIfAbsent("other.png", next, id)).rejects.toThrow("disk full");
});

it.each(["moved.png", null])("verifies, replays and restores mobile moves to %s", async (to) => {
  const { vault, storage } = setup();
  const hash = await hashBytes(base);
  const move = () => vault.moveVerifiedFile(path, to, hash, base.length, id);
  await vault.writeBinary(path, base);
  expect(await move()).toBe(true);
  expect(await move()).toBe(true);
  expect(await vault.exists(path)).toBe(false);
  if (to) {
    expect(await vault.readBytes(to)).toEqual(base);
    expect((await storage.list(".trash/synch-" + id)).files).toEqual([]);
    await vault.writeBinary(to, next);
    expect(await move()).toBe(false);
    await vault.writeBinary(path, base);
    expect(await move()).toBe(false);
    expect(await vault.readBytes(to)).toEqual(next);
  } else {
    expect(await vault.moveVerifiedFile(path, path, hash, base.length, id)).toBe(true);
    expect(await vault.readBytes(path)).toEqual(base);
  }
});

it("restores an edit that races a mobile rename and preserves an occupied destination", async () => {
  const { vault, storage } = setup();
  await vault.writeBinary(path, base);
  const rename = storage.rename.bind(storage);
  vi.spyOn(storage, "rename").mockImplementationOnce(async (from, to) => {
    await vault.writeBinary(from, next);
    await rename(from, to);
  });
  expect(
    await vault.moveVerifiedFile(path, "new.png", await hashBytes(base), base.length, id),
  ).toBe(false);
  expect(await vault.readBytes(path)).toEqual(next);
  expect(await vault.exists("new.png")).toBe(false);
});

it("recovers a mobile conflict rollback after the copy entered trash", async () => {
  const { vault, storage } = setup();
  const hash = await hashBytes(base);
  const copy = "copy.png";
  const undo = id + "-c";
  const dir = ".trash/synch-" + undo;
  await vault.writeBinary(path, base);
  expect(await vault.moveVerifiedFile(path, copy, hash, base.length, id)).toBe(true);
  await storage.mkdir(dir);
  await storage.rename(copy, dir + "/" + crypto.randomUUID());
  expect(await vault.moveVerifiedFile(path, path, hash, base.length, id)).toBe(true);
  expect(await vault.readBytes(path)).toEqual(base);
  expect(await vault.exists(copy)).toBe(false);
  expect((await storage.list(dir)).files).toEqual([]);
});

it("resumes a captured displacement without touching either reused name", async () => {
  const { vault, storage } = setup();
  const operation = id + "-0";
  const directory = ".trash/synch-" + operation;
  const saved = directory + "/" + crypto.randomUUID();
  const hash = await hashBytes(base);
  await storage.mkdir(".trash");
  await storage.mkdir(directory);
  await vault.writeBinary(saved, base);
  await vault.writeBinary(path, next);
  await vault.writeBinary("taken.png", next);
  expect(await vault.hasMoveCapture(operation)).toBe(true);
  expect(await vault.moveVerifiedFile(path, "taken.png", hash, next.length, operation)).toBe(false);
  expect(await vault.hasMoveCapture(operation)).toBe(true);
  expect(await vault.moveVerifiedFile(path, "free.png", hash, next.length, operation)).toBe(true);
  expect(await vault.hasMoveCapture(operation)).toBe(false);
  expect(await vault.readBytes("free.png")).toEqual(base);
  expect(await vault.readBytes("taken.png")).toEqual(next);
  expect(await vault.readBytes(path)).toEqual(next);
});

it("does not treat unrecognized trash contents as a completed displacement", async () => {
  const { vault, storage } = setup();
  const operation = id + "-0";
  const directory = ".trash/synch-" + operation;
  await storage.mkdir(".trash");
  await storage.mkdir(directory);
  await storage.mkdir(directory + "/unknown");
  await expect(vault.hasMoveCapture(operation)).rejects.toThrow(
    "Cannot use the replacement directory",
  );
});

it("preserves a source recreated while the first displacement is being captured", async () => {
  const { vault, storage } = setup();
  const operation = id + "-0";
  await writeMode(storage);
  await vault.writeBinary(path, base);
  const rename = storage.rename.bind(storage);
  vi.spyOn(storage, "rename").mockImplementationOnce(async (from, to) => {
    await rename(from, to);
    await vault.writeBinary(from, next);
  });
  expect(
    await vault.moveVerifiedFile(
      path,
      "recovered.png",
      await hashBytes(base),
      base.length,
      operation,
    ),
  ).toBe(true);
  expect(await vault.readBytes(path)).toEqual(next);
  expect(await vault.readBytes("recovered.png")).toEqual(base);
  expect(await vault.hasMoveCapture(operation)).toBe(false);
});

it("waits for an aborted session's in-flight capture before probing a displacement", async () => {
  const { vault, storage, controller } = setup();
  const operation = id + "-0";
  await writeMode(storage);
  await vault.writeBinary(path, base);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rename = storage.rename.bind(storage);
  vi.spyOn(storage, "rename").mockImplementationOnce(async (from, to) => {
    entered.resolve();
    await release.promise;
    await rename(from, to);
  });
  const move = vault.moveVerifiedFile(
    path,
    "other.png",
    await hashBytes(base),
    base.length,
    operation,
  );
  await entered.promise;
  controller.abort();
  const list = vi.spyOn(storage, "list");
  const probe = vault.hasMoveCapture(operation);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const early = list.mock.calls.length;
  release.resolve();
  expect(await move).toBe(false);
  expect(await probe).toBe(true);
  expect(early).toBe(0);
});
