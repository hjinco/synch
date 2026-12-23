import { it, expect } from "bun:test";
import { encode } from "./context";
import type { Context } from "./context";

export function concurrency({ setup, protocol, mobile }: Context) {
  // Adaptive can prepare the whole small batch while earlier commits or
  // installs wait. Its HTTP target limits concurrent requests, not total requests.
  it.runIf(protocol === "v3")(
    "syncs independent notes while the first commit and copy are waiting",
    async () => {
      const sender = await setup();
      const width = mobile ? 8 : 12;
      const notes = Array.from({ length: width }, (_, i) => `note-${i}.md`);
      for (const name of notes) await sender.vault.save(name, encode(name));
      const push = await sender.device.network.controls.during(
        "commit",
        () => sender.runtime.syncOnce(undefined),
        async () => {
          await expect
            .poll(() => sender.device.network.uploads.length, { timeout: 5000 })
            .toBe(width);
          expect(await sender.store.getCursor()).toBe(0);
        },
      );
      expect(push.complete, String(sender.device.errors)).toBe(true);
      expect(await sender.store.getCursor()).toBe(notes.length);
      expect(await sender.store.listDirtyEntries()).toEqual([]);

      const peer = await setup(undefined, { remote: sender.remote });
      const copy = Promise.withResolvers<void>();
      let copyStarted = false;
      peer.vault.duringNextRead(() => {
        copyStarted = true;
        return copy.promise;
      });
      const pull = peer.runtime.pullOnlyOnce();
      try {
        await expect.poll(() => copyStarted, { timeout: 5000 }).toBe(true);
        await expect
          .poll(() => peer.device.network.downloads.length, { timeout: 5000 })
          .toBe(width);
        expect(await peer.store.getCursor()).toBe(0);
      } finally {
        copy.resolve();
      }
      await pull;
      expect(await peer.store.getCursor()).toBe(notes.length);
      for (const name of notes)
        expect(await peer.vault.adapter.readBytes(name)).toEqual(encode(name));
      expect(peer.device.errors).toEqual([]);
    },
  );

  it.runIf(protocol === "v3")(
    "finishes active uploads after a sibling fails and retries only pending notes",
    async () => {
      const sender = await setup();
      // This test injects a per-file PUT failure on a server without SBT2.
      sender.device.network.blockPutBatch = false;
      const width = mobile ? 2 : 4;
      for (let i = 0; i <= width; i++) await sender.vault.save(`note-${i}.md`, encode(String(i)));
      const { controls } = sender.device.network;
      const push = await controls.during(
        "upload",
        () => controls.failUpload("unavailable", () => sender.runtime.syncOnce(undefined), 1),
        async () => {
          await expect
            .poll(() => controls.uploadAttempts, { timeout: 5000 })
            .toBeGreaterThanOrEqual(width);
        },
      );
      expect(push.complete).toBe(false);
      expect(await sender.store.getCursor()).toBe(0);
      // One PUT failed. Any notes that had not started must also remain dirty.
      expect(controls.uploadAttempts).toBeLessThanOrEqual(width + 1);
      expect(await sender.store.listDirtyEntries()).toHaveLength(
        width + 2 - controls.uploadAttempts,
      );
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      expect(await sender.store.getCursor()).toBe(width + 1);
      expect(await sender.store.listDirtyEntries()).toEqual([]);
      expect(controls.uploadAttempts).toBe(width + 2);
    },
  );

  it.runIf(protocol === "v3")(
    "waits for an active vault copy when a sibling install fails",
    async () => {
      const sender = await setup();
      const width = mobile ? 2 : 4;
      const notes = Array.from({ length: width + 1 }, (_, i) => `note-${i}.md`);
      for (const name of notes) await sender.vault.save(name, encode(name));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

      const peer = await setup(undefined, { remote: sender.remote });
      const { adapter } = peer.vault;
      const create = adapter.writeBytesIfAbsent.bind(adapter);
      const gate = Promise.withResolvers<void>();
      let started = false;
      let copied = false;
      let failed = false;
      adapter.writeBytesIfAbsent = async (name, bytes, operation) => {
        if (!started) {
          started = true;
          await gate.promise;
          copied = await create(name, bytes, operation);
          return copied;
        }
        if (!failed) {
          failed = true;
          throw new Error("sibling install failed");
        }
        return create(name, bytes, operation);
      };
      const pull = peer.runtime.pullOnlyOnce().catch((error: Error) => ({ error, copied }));
      try {
        await expect.poll(() => failed, { timeout: 5000 }).toBe(true);
      } finally {
        gate.resolve();
      }
      expect(await pull).toMatchObject({
        error: { message: "sibling install failed" },
        copied: true,
      });
      expect(peer.device.network.downloads).toHaveLength(notes.length);
      expect(await peer.store.getCursor()).toBe(0);
      adapter.writeBytesIfAbsent = create;
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(notes.length);
      for (const name of notes) expect(await adapter.readBytes(name)).toEqual(encode(name));
    },
  );
}
