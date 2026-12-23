import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { expect, it, vi } from "bun:test";
import { createTestPlugin } from "../test-support/test-plugin";
import { supportsProtectedCopy } from "./replacements/host-files";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { moveVerified } from "./verified-move";

const from = "note.md";
const target = "moved.md";
const operation = crypto.randomUUID() + "-2";
const dir = ".trash/synch-" + operation;

async function setup() {
  const plugin = createTestPlugin();
  const storage = plugin.app.vault.adapter;
  await storage.write(from, "base");
  expect(await supportsProtectedCopy(storage)).toBe(true);
  const hash = await hashBytes(new TextEncoder().encode("base"));
  const open = () => new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
  const move = (to: string | null, limit = 4) =>
    open().moveVerifiedFile(from, to, hash, limit, operation);
  return { storage, move };
}

it.each([target, null])("verifies capture on restart after moving to %s", async (to) => {
  const { storage, move } = await setup();
  const remove = vi.spyOn(storage, "remove");
  expect(await move(to)).toBe(true);
  expect(await storage.exists(from)).toBe(false);
  if (to) expect(await storage.read(to)).toBe("base");
  expect(await move(to)).toBe(true);
  const { files } = await storage.list(dir);
  expect(files).toHaveLength(1);
  await storage.write(files[0], "edit");
  expect(await move(to)).toBe(false);
  expect(remove).not.toHaveBeenCalled();
});

it.each([target, null])(
  "restores a larger save racing capture for %s without reading past the limit",
  async (to) => {
    const { storage, move } = await setup();
    const rename = storage.rename.bind(storage);
    const read = vi.spyOn(storage, "readBinary");
    vi.spyOn(storage, "rename").mockImplementationOnce(async (source, capture) => {
      await storage.write(source, "larger save");
      await rename(source, capture);
    });
    expect(await move(to)).toBe(false);
    expect(read.mock.calls.every(([path]) => path === from || path === to)).toBe(true);
    expect(await storage.read(from)).toBe("larger save");
    expect(await move(to)).toBe(false);
    expect(await storage.read(from)).toBe("larger save");
  },
);

it.each([target, null])(
  "can retry %s with the restored edit and keeps the old capture",
  async (to) => {
    const { storage, move } = await setup();
    const rename = storage.rename.bind(storage);
    vi.spyOn(storage, "rename").mockImplementationOnce(async (source, capture) => {
      await storage.write(source, "edit");
      await rename(source, capture);
    });
    expect(await move(to)).toBe(false);
    expect(await storage.read(from)).toBe("edit");
    const { files } = await storage.list(".trash");
    expect(files).toHaveLength(1);
    const changed = await hashBytes(new TextEncoder().encode("edit"));
    expect(await moveVerified(storage, from, to, changed, 4, operation)).toBe(true);
    expect(await storage.exists(from)).toBe(false);
    expect(await storage.read(files[0])).toBe("edit");
    if (to) expect(await storage.read(to)).toBe("edit");
  },
);

it("preserves both a changed capture and a recreated source", async () => {
  const { storage, move } = await setup();
  const rename = storage.rename.bind(storage);
  vi.spyOn(storage, "rename").mockImplementationOnce(async (source, capture) => {
    await storage.write(source, "edit");
    await rename(source, capture);
    await storage.write(source, "new");
  });
  expect(await move(null)).toBe(false);
  expect(await storage.read(from)).toBe("new");
  const [saved] = (await storage.list(".trash")).files;
  expect(await storage.read(saved)).toBe("edit");
  const hash = await hashBytes(new TextEncoder().encode("new"));
  expect(await moveVerified(storage, from, null, hash, 3, operation)).toBe(true);
  expect(await storage.read(saved)).toBe("edit");
  expect(await storage.read((await storage.list(dir)).files[0])).toBe("new");
});

it.each(["before", "after"])(
  "preserves a competing destination saved %s the rename copy",
  async (when) => {
    const { storage, move } = await setup();
    const copy = storage.copy.bind(storage);
    vi.spyOn(storage, "copy").mockImplementationOnce(async (source, destination) => {
      if (when === "before") await storage.write(destination, "edit");
      await copy(source, destination);
      if (when === "after") await storage.write(destination, "edit");
    });
    expect(await move(target)).toBe(false);
    expect(await storage.read(from)).toBe("base");
    expect(await storage.read(target)).toBe("edit");
  },
);

it("does not read or move a source outside the admitted size", async () => {
  const { storage, move } = await setup();
  const read = vi.spyOn(storage, "readBinary");
  expect(await move(target, 3)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(await storage.read(from)).toBe("base");
  expect(await storage.exists(target)).toBe(false);
});

it("finishes a rename interrupted between capture and copy without replacing a later save", async () => {
  const { storage, move } = await setup();
  await storage.mkdir(".trash");
  await storage.mkdir(dir);
  await storage.rename(from, dir + "/" + crypto.randomUUID());
  expect(await move(target)).toBe(true);
  expect(await storage.read(target)).toBe("base");
  await storage.write(target, "edit");
  expect(await move(target)).toBe(false);
  expect(await storage.read(target)).toBe("edit");
  expect(await storage.exists(from)).toBe(false);
});

it.each(["rename", "copy"] as const)(
  "resumes after %s succeeded but reported a failure",
  async (method) => {
    const { storage, move } = await setup();
    const perform = storage[method].bind(storage);
    vi.spyOn(storage, method).mockImplementationOnce(async (source, destination) => {
      await perform(source, destination);
      throw new Error("Interrupted");
    });
    await expect(move(target)).rejects.toThrow("Interrupted");
    expect(await storage.exists(from)).toBe(false);
    expect(await move(target)).toBe(true);
    expect(await storage.read(target)).toBe("base");
  },
);

it("keeps an ambiguous partial rename copy and restores the original without replacing it", async () => {
  const { storage, move } = await setup();
  vi.spyOn(storage, "copy").mockImplementationOnce(async (_, destination) => {
    await storage.write(destination, "ba");
    throw new Error("Interrupted");
  });
  await expect(move(target)).rejects.toThrow("Interrupted");
  expect(await move(target)).toBe(false);
  expect(await storage.read(from)).toBe("base");
  expect(await storage.read(target)).toBe("ba");
});

it("restores a captured local rename only to its vacant name", async () => {
  const { storage, move } = await setup();
  expect(await move(null)).toBe(true);
  const { files } = await storage.list(dir);
  await storage.write(from, "new");
  expect(await move(from)).toBe(false);
  expect(await storage.read(from)).toBe("new");
  await storage.remove(from);
  await storage.write(files[0], "edit");
  expect(await move(from)).toBe(false);
  expect(await storage.exists(from)).toBe(false);
  await storage.write(files[0], "base");
  expect(await move(from)).toBe(true);
  expect(await storage.read(from)).toBe("base");
  expect(await storage.read(files[0])).toBe("base");
});

it.each(["retry", "restart"] as const)(
  "resumes a conflict rollback on %s without replacing the forward capture",
  async (method) => {
    const { storage, move } = await setup();
    const hash = await hashBytes(new TextEncoder().encode("base"));
    expect(await move(target)).toBe(true);
    const [original] = (await storage.list(dir)).files;
    // The forward capture is retained for open handles. It must never be
    // mistaken for a fresh capture of the conflict copy.
    expect(await moveVerified(storage, target, from, hash, 4, operation)).toBe(false);
    const undo = () => moveVerified(storage, target, from, hash, 4, operation + "-c");
    vi.spyOn(storage, "copy").mockRejectedValueOnce(new Error("Interrupted"));
    await expect(undo()).rejects.toThrow("Interrupted");
    expect(await storage.exists(from)).toBe(false);
    expect(await storage.exists(target)).toBe(false);
    // A restart only knows the original revision and vacant live path.
    expect(await (method === "retry" ? undo() : move(from))).toBe(true);
    expect(await storage.read(from)).toBe("base");
    expect(await storage.read(original)).toBe("base");
    expect(await storage.exists(target)).toBe(false);
  },
);

it.each(["note (conflict abc).md", null])(
  "preserves the merge capture during conflict fallback to %s",
  async (to) => {
    const { storage, move } = await setup();
    const hash = await hashBytes(new TextEncoder().encode("base"));
    expect(await move(target)).toBe(true);
    const [first] = (await storage.list(dir)).files;
    expect(await moveVerified(storage, target, to, hash, 4, operation)).toBe(false);
    const fallback = () => moveVerified(storage, target, to, hash, 4, operation + "-f");
    if (to) {
      vi.spyOn(storage, "copy").mockRejectedValueOnce(new Error("Interrupted"));
      await expect(fallback()).rejects.toThrow("Interrupted");
    }
    expect(await fallback()).toBe(true);
    expect(await fallback()).toBe(true);
    expect(await storage.exists(target)).toBe(false);
    expect(await storage.read(first)).toBe("base");
    if (to) expect(await storage.read(to)).toBe("base");
    expect((await storage.list(dir + "-f")).files).toHaveLength(1);
  },
);

it("resumes an older conflict capture with no separate fallback directory", async () => {
  const { storage, move } = await setup();
  const hash = await hashBytes(new TextEncoder().encode("base"));
  vi.spyOn(storage, "copy").mockRejectedValueOnce(new Error("Interrupted"));
  await expect(move(target)).rejects.toThrow("Interrupted");
  expect(await moveVerified(storage, from, target, hash, 4, operation + "-f")).toBe(true);
  expect(await storage.read(target)).toBe("base");
});

it("does not substitute the original capture for a changed fallback capture", async () => {
  const { storage, move } = await setup();
  const hash = await hashBytes(new TextEncoder().encode("base"));
  expect(await move(target)).toBe(true);
  const fallback = () => moveVerified(storage, target, null, hash, 4, operation + "-f");
  expect(await fallback()).toBe(true);
  const [capture] = (await storage.list(dir + "-f")).files;
  await storage.write(capture, "edit");
  expect(await fallback()).toBe(false);
  const [original] = (await storage.list(dir)).files;
  expect(await storage.read(original)).toBe("base");
  expect(await storage.read(capture)).toBe("edit");
});

it.each(["edited", "ambiguous", "empty"] as const)(
  "does not revive the forward capture after an %s rollback",
  async (reason) => {
    const { storage, move } = await setup();
    const hash = await hashBytes(new TextEncoder().encode("base"));
    expect(await move(target)).toBe(true);
    const [original] = (await storage.list(dir)).files;
    vi.spyOn(storage, "copy").mockRejectedValueOnce(new Error("Interrupted"));
    await expect(moveVerified(storage, target, from, hash, 4, operation + "-c")).rejects.toThrow(
      "Interrupted",
    );
    const [rollback] = (await storage.list(dir + "-c")).files;
    const edit = reason === "edited" ? rollback : dir + "-c/" + crypto.randomUUID();
    if (reason === "empty") await storage.remove(rollback);
    else await storage.write(edit, "edit");
    expect(await move(from)).toBe(false);
    expect(await move(target)).toBe(false);
    expect(await move(null)).toBe(false);
    expect(await moveVerified(storage, from, target, hash, 4, operation + "-f")).toBe(false);
    expect(await storage.exists(from)).toBe(false);
    expect(await storage.exists(target)).toBe(false);
    expect(await storage.read(original)).toBe("base");
    if (reason !== "empty") expect(await storage.read(edit)).toBe("edit");
  },
);

it("can verify a visible copy when a rollback stopped before capturing it", async () => {
  const { storage, move } = await setup();
  const hash = await hashBytes(new TextEncoder().encode("base"));
  expect(await move(target)).toBe(true);
  expect(
    await moveVerified(storage, target, from, hash, 4, operation + "-c", null, () => false),
  ).toBe(false);
  expect((await storage.list(dir + "-c")).files).toEqual([]);
  expect(await move(target)).toBe(true);
  expect(await storage.exists(from)).toBe(false);
  await storage.write(target, "edit");
  expect(await move(target)).toBe(false);
  expect(await storage.read(target)).toBe("edit");
  await storage.remove(target);
  expect(await move(target)).toBe(false);
  expect(await storage.exists(target)).toBe(false);
});
