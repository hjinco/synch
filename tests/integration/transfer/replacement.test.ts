import { expect, it, vi } from "bun:test";
import { digest, SnapshotVault, wasm } from "../../harness/wasm";
import { MiB, transferFixture } from "./fixture";

const setup = transferFixture();

it.each(["complete", "partial", "edited", "omitted", "superseded"])(
  "rechecks the %s destination after an ambiguous Wasm copy",
  async (outcome) => {
    const { baseUrl, remote } = await setup();
    const sender = await wasm(baseUrl, remote);
    const path = "copy.md";
    const text = "uploaded";
    sender.vault.seedText(path, text);
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    const first = await wasm(baseUrl, remote);
    const { vault, store } = first;
    const live = outcome === "partial" ? "up" : outcome === "edited" ? "new edit" : text;
    const copy = vi.spyOn(vault, "writeBytesIfAbsent").mockImplementationOnce(async (dest) => {
      vault.seedText(dest, live);
      const interrupted = new Error("Copy interrupted");
      first.budget.dispose(interrupted);
      throw interrupted;
    });
    await first.device.runtime.syncOnce(undefined);
    expect(copy).toHaveBeenCalledOnce();
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
    await first.close();

    // The installation journal can outlive the incremental listing.
    const superseded = outcome === "superseded";
    if (superseded) {
      await sender.device.write(path, "latest");
      expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
      Object.assign(vault, {
        blockWrites: { create: true, replaceText: true },
        canCompareTextForWrite: () => true,
        writeTextIfUnchanged: async (name: string, expected: string, replacement: string) => {
          if ((await vault.readText(name)) !== expected) return false;
          await vault.writeText(name, replacement);
          return true;
        },
      });
    }
    await sender.close();
    const head = superseded ? 2 : 1;
    if (outcome === "omitted" || superseded) await store.setCursor(head);
    const next = await wasm(baseUrl, remote, vault, store);
    await next.device.runtime.syncOnce(undefined);
    expect(copy).toHaveBeenCalledOnce();
    expect(await vault.readText(path)).toBe(superseded ? "latest" : live);
    const revision = live === text ? head : 0;
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: revision });
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseRevision: revision, remoteRevision: head }]);
    expect(next.device.network.uploads).toHaveLength(0);
  },
);

it("passes the admitted size and revision to the verified Wasm move callback", async () => {
  const { baseUrl, remote } = await setup();
  const sender = await wasm(baseUrl, remote);
  sender.vault.seedText("a.md", "note");
  await sender.device.runtime.syncOnce(undefined);
  const vault = new SnapshotVault();
  const move = vi.fn(
    async (from: string, to: string | null, _hash: string, _limit: number, _operation: string) => {
      if (to === null) await vault.remove(from);
      else await vault.rename(from, to);
      return true;
    },
  );
  Object.assign(vault, {
    blockWrites: { create: true, rename: true, remove: true },
    moveVerifiedFile: move,
  });
  const reader = await wasm(baseUrl, remote, vault);
  await reader.device.runtime.syncOnce(undefined);
  await sender.device.rename("a.md", "b.md");
  await sender.device.runtime.syncOnce(undefined);
  await reader.device.runtime.syncOnce(undefined);
  expect(await vault.readText("b.md")).toBe("note");
  await sender.device.remove("b.md");
  await sender.device.runtime.syncOnce(undefined);
  await reader.device.runtime.syncOnce(undefined);
  const hash = digest(new TextEncoder().encode("note"));
  expect(move.mock.calls).toEqual([
    ["a.md", "b.md", hash, 4, expect.stringMatching(/-2$/)],
    ["b.md", null, hash, 4, expect.stringMatching(/-3$/)],
  ]);
  expect(await vault.exists("b.md")).toBe(false);
  expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
});

it.each([1, 8 * MiB + 1])(
  "keeps an external save after a %i-byte conditional replacement",
  async (length) => {
    const { baseUrl, remote } = await setup();
    const sender = await wasm(baseUrl, remote);
    sender.vault.seedText("a.md", "long base");
    await sender.device.runtime.syncOnce(undefined);
    const vault = new SnapshotVault();
    const replace = vi.fn(async (path: string, previous: string, next: string) => {
      expect(previous).toBe("long base");
      await vault.writeText(path, next);
      await vault.writeText(path, "edit");
      return true;
    });
    Object.assign(vault, {
      blockWrites: { create: true, replaceText: true },
      canCompareTextForWrite: () => true,
      writeTextIfUnchanged: replace,
    });
    const limit = 32 * MiB;
    const reader = await wasm(baseUrl, remote, vault, undefined, limit);
    await reader.device.runtime.syncOnce(undefined);
    await sender.device.write("a.md", "x".repeat(length));
    await sender.device.runtime.syncOnce(undefined);
    await reader.device.runtime.syncOnce(undefined);
    expect(replace).toHaveBeenCalledOnce();
    reader.check(length > 8 * MiB ? 36 * MiB + length - limit : 0);
    expect(await vault.readText("a.md")).toBe("edit");
    expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    const [rows] = await reader.store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseRevision: 1, remoteRevision: 2 }]);
  },
);
