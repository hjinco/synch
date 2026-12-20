import {
  afterAll,
  aroundEach,
  beforeAll,
  beforeEach,
  onTestFinished,
  describe,
  expect,
  it,
  vi,
} from "bun:test";
import { createVault, signUp, type TestVault } from "@synch/sync-testkit/account";
import { seedLegacy } from "../fixed/legacy";
import { startUpgradeServer, startServer, type TestServer } from "@synch/sync-testkit/server";
import { Device } from "../harness/device";
import { testRuntimes } from "../harness/server";

const runtimes = testRuntimes();

it.runIf(runtimes.includes("self-host"))(
  "upgrades existing replicas with remote moves and offline edits",
  async () => {
    const server = await startUpgradeServer();
    const devices: Device[] = [];
    onTestFinished(async () => {
      await Promise.all(devices.map((device) => device.close()));
      await server.close();
    });
    const remote = await createVault(server.baseUrl, await signUp(server.baseUrl));
    const a = new Device("A", server.baseUrl, remote, remote.key);
    const b = new Device("B", server.baseUrl, remote, await remote.unlock());
    devices.push(a, b);
    for (const device of devices) await device.initialize(remote);
    await a.connect();
    await a.write("move.md", "original");
    await a.write("edit.md", "original");
    await a.write("merge.md", "one\ntwo\nthree\n");
    await a.sync();
    await b.connect();
    await b.sync();
    await a.disconnect();
    await b.disconnect();

    await a.rename("move.md", "moved.md");
    await a.rename("edit.md", "edited.md");
    await a.write("edited.md", "updated");
    await a.write("merge.md", "ONE\ntwo\nthree\n");
    await b.write("merge.md", "one\ntwo\nTHREE\n");
    await server.upgrade();
    await a.connect();
    await a.sync();
    await b.connect();
    await b.sync();
    await a.sync();
    for (const device of devices) {
      expect(await device.vault.readText("moved.md")).toBe("original");
      expect(await device.vault.readText("edited.md")).toBe("updated");
      expect(await device.vault.readText("merge.md")).toBe("ONE\ntwo\nTHREE\n");
      expect(await device.runtime.hasPendingMutations()).toBe(false);
      expect(await device.runtime.getEntryIdForPath("move.md")).toBeFalsy();
      expect(await device.runtime.getEntryIdForPath("edit.md")).toBeFalsy();
    }
  },
);

describe.each([...runtimes, ...(runtimes.includes("self-host") ? ["legacy" as const] : [])])(
  "encrypted sync (%s, Wasm + Wasm)",
  (runtime) => {
    const legacy = runtime === "legacy";
    let server: TestServer;
    let cookie: string;
    let remote: TestVault;
    let a: Device;
    let b: Device;
    let devices: Device[];

    beforeAll(async () => {
      server = legacy ? await startUpgradeServer() : await startServer(runtime);
      cookie = await signUp(server.baseUrl);
    });
    afterAll(async () => {
      await server?.close();
    });
    beforeEach(async () => {
      devices = [];
      remote = await createVault(server.baseUrl, cookie);
      a = await device("A", remote.key);
      b = await device("B", await remote.unlock());
    });
    aroundEach(async (runTest, context) => {
      try {
        await runTest();
        if (context.task.result.state === "fail") {
          console.error(
            JSON.stringify(await Promise.all(devices.map((device) => device.debug())), null, 2),
          );
          console.error(server.logs());
        }
      } finally {
        await Promise.all(devices.map((device) => device.close()));
      }
    });
    async function device(name: string, key: Uint8Array) {
      const value = new Device(name, server.baseUrl, remote, key);
      devices.push(value);
      await value.initialize(remote);
      return value;
    }
    async function settle(...clients: Device[]) {
      for (const client of clients) await client.sync();
      for (const client of clients) {
        await expect.poll(() => client.runtime.hasPendingMutations()).toBe(false);
        expect(client.errors).toEqual([]);
      }
    }
    async function seed(path = "note.md", content: string | Uint8Array = "one\ntwo\nthree\n") {
      await a.connect();
      await a.write(path, content);
      await settle(a);
      await b.connect();
      await settle(b);
      expect(await b.vault.readBytes(path)).toEqual(await a.vault.readBytes(path));
      await a.disconnect();
      await b.disconnect();
    }
    async function seedMergeBase(content = "one\ntwo\nthree\n") {
      if (legacy) return seed("note.md", content);
      // Converting a legacy file retains the exact base even for rapid edits.
      await seedLegacy(server.baseUrl, remote, { "note.md": new TextEncoder().encode(content) });
      await a.runtime.pullOnlyOnce();
      await b.runtime.pullOnlyOnce();
    }
    async function syncInOrder(first: Device, second: Device) {
      await first.connect();
      await settle(first);
      await second.connect();
      await settle(second, first);
    }
    async function stable() {
      const before = await Promise.all([a.snapshot(), b.snapshot()]);
      await settle(a, b, a);
      await a.disconnect();
      await b.disconnect();
      await a.connect();
      await b.connect();
      await settle(a, b, a);
      expect(await Promise.all([a.snapshot(), b.snapshot()])).toEqual(before);
    }

    it("round-trips text and binary, rename and delete, with ciphertext on the wire", async () => {
      const secret = "private-note-body-40adbbad\n";
      const path = "private-folder-93734/private-note.md";
      await a.connect();
      await b.connect();
      await a.write(path, secret);
      await a.write("image.png", new Uint8Array([0, 255, 23, 0, 14]));
      await settle(a, b);
      expect(await b.vault.readText(path)).toBe(secret);
      expect(await b.vault.readBytes("image.png")).toEqual(new Uint8Array([0, 255, 23, 0, 14]));
      const commits = a.network.sent
        .map((text) => JSON.parse(text))
        .filter((frame) => frame.type === "commit_mutations");
      expect(commits.length).toBeGreaterThan(0);
      for (const mutation of commits.flatMap((frame) => frame.mutations)) {
        expect(!!mutation.contentRef).toBe(!legacy);
      }
      expect(a.diagnostics.getSnapshot().text).toContain('file_sync_completed direction="upload"');
      expect(b.diagnostics.getSnapshot().text).toContain(
        'file_sync_completed direction="download"',
      );
      expect(a.network.uploads.length).toBeGreaterThan(0);
      expect(b.network.downloads).toEqual(expect.arrayContaining(a.network.uploads));
      for (const text of [
        ...a.network.sent,
        ...b.network.received,
        ...a.network.uploads.map((bytes) => new TextDecoder().decode(bytes)),
      ]) {
        expect(text).not.toContain(path);
        expect(text).not.toContain(secret.trim());
      }
      const id = await a.runtime.getEntryIdForPath(path);
      const uploads = a.network.uploads.length;
      await a.rename(path, "renamed.md");
      await a.rename("image.png", "Archive/image.png");
      await settle(a, b);
      expect(a.network.uploads).toHaveLength(uploads);
      expect(await b.vault.readBytes("Archive/image.png")).toEqual(
        new Uint8Array([0, 255, 23, 0, 14]),
      );
      expect(await b.runtime.getEntryIdForPath("renamed.md")).toBe(id);
      expect(await b.vault.exists(path)).toBe(false);
      await a.write("renamed.md", "updated\n");
      await settle(a, b);
      expect(await b.vault.readText("renamed.md")).toBe("updated\n");
      await a.remove("renamed.md");
      await a.remove("Archive/image.png");
      await settle(a, b);
      expect(await b.snapshot()).toEqual({});
      await stable();
    });

    it("skips excluded attachment and folder downloads and catches up when the device reconnects at the same cursor", async () => {
      b.updateFileRules({ includePdf: false, excludedFolders: ["Archive"] });
      await a.connect();
      await a.write("paper.pdf", "desktop PDF");
      await a.write("Archive/notes.md", "archived");
      await a.write("today.md", "visible");
      await settle(a);
      await b.connect();
      await settle(b);
      expect(b.network.downloads).toHaveLength(1);
      expect(await b.vault.readText("today.md")).toBe("visible");
      expect(await b.vault.exists("paper.pdf")).toBe(false);
      expect(await b.vault.exists("Archive/notes.md")).toBe(false);
      expect(await b.store.getCursor()).toBe(await a.store.getCursor());
      await b.disconnect();

      b.updateFileRules({ includePdf: true });
      await b.connect();
      await expect.poll(() => b.vault.exists("paper.pdf")).toBe(true);
      expect(await b.vault.readText("paper.pdf")).toBe("desktop PDF");
      expect(await b.vault.exists("Archive/notes.md")).toBe(false);
      expect(b.network.downloads).toHaveLength(2);
    });

    it("keeps a phone edit through a failed inclusion scan and a subsequent realtime update", async () => {
      await seed("paper.pdf", "base");
      b.updateFileRules({ includePdf: false });
      await a.connect();
      await a.write("paper.pdf", "desktop edit");
      await settle(a);
      await b.connect();
      await settle(b);
      await b.vault.writeText("paper.pdf", "phone-only edit");
      await b.vault.writeText("unrelated.md", "unreadable during scan");
      const read = b.vault.readBytes.bind(b.vault);
      const faultyDisk = vi.spyOn(b.vault, "readBytes").mockImplementation(async (path) => {
        if (path === "unrelated.md") throw new Error("disk read failed");
        return read(path);
      });
      b.updateFileRules({ includePdf: true });
      await expect(b.runtime.reconcileOnce()).rejects.toThrow("disk read failed");
      const downloads = b.network.downloads.length;
      await a.write("other.md", "new realtime update");
      await settle(a);
      await expect
        .poll(() => b.errors.some((error) => String(error).includes("disk read failed")))
        .toBe(true);
      expect(await b.vault.readText("paper.pdf")).toBe("phone-only edit");
      expect(b.network.downloads).toHaveLength(downloads);
      faultyDisk.mockRestore();
      b.errors.length = 0;
      await b.runtime.syncNow();
      await expect.poll(() => b.vault.readText("paper.pdf")).toBe("desktop edit");
      const copies = (await b.vault.listFiles()).filter((file) =>
        file.path.includes(legacy ? ".sync-conflict-" : " (conflict "),
      );
      expect(await Promise.all(copies.map((file) => b.vault.readText(file.path)))).toEqual([
        "phone-only edit",
      ]);
    });

    it.runIf(!legacy)(
      "keeps both local files when an excluded rename still owns the original remote path",
      async () => {
        await seed("a.pdf", "original");
        await b.rename("a.pdf", "Archive/a.pdf");
        await b.write("a.pdf", "replacement");
        b.updateFileRules({ excludedFolders: ["Archive"] });
        await b.connect();
        await b.runtime.syncNow();
        expect(await b.runtime.hasPendingMutations()).toBe(true);
        expect(await b.vault.readText("Archive/a.pdf")).toBe("original");
        expect(await b.vault.readText("a.pdf")).toBe("replacement");
        expect(await a.vault.readText("a.pdf")).toBe("original");

        await b.disconnect();
        b.errors.length = 0;
        await b.rename("a.pdf", "replacement.pdf");
        b.updateFileRules({ excludedFolders: [] });
        await syncInOrder(b, a);
        expect(await a.vault.readText("Archive/a.pdf")).toBe("original");
        expect(await a.vault.readText("replacement.pdf")).toBe("replacement");
        expect(await b.snapshot()).toEqual(await a.snapshot());
      },
    );

    it.runIf(legacy)(
      "syncs the replacement at a reused path while its original file is excluded",
      async () => {
        await seed("a.pdf", "original");
        await b.rename("a.pdf", "Archive/a.pdf");
        await b.write("a.pdf", "replacement");
        b.updateFileRules({ excludedFolders: ["Archive"] });
        await syncInOrder(b, a);
        expect(await a.vault.readText("a.pdf")).toBe("replacement");
        expect(await a.vault.exists("Archive/a.pdf")).toBe(false);
        expect(await b.vault.readText("Archive/a.pdf")).toBe("original");

        b.updateFileRules({ excludedFolders: [] });
        await settle(b, a);
        expect(await a.vault.readText("Archive/a.pdf")).toBe("original");
        expect(await a.vault.readText("a.pdf")).toBe("replacement");
        expect(b.conflicts).toEqual([]);
      },
    );

    it("preserves Markdown bytes and the BOM through download, scan and text merge", async () => {
      const encode = (text: string) => new TextEncoder().encode(text);
      await seedMergeBase("\uFEFFone\ntwo\nthree\n");
      expect((await b.runtime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
      await a.write("note.md", encode("\uFEFFONE\ntwo\nthree\n"));
      // The local edit reaches disk before the receiving device delivers its event.
      await b.vault.writeBinary("note.md", encode("\uFEFFone\ntwo\nTHREE\n"));
      await syncInOrder(a, b);
      const expected = encode("\uFEFFONE\ntwo\nTHREE\n");
      expect(await a.vault.readBytes("note.md")).toEqual(expected);
      expect(await b.vault.readBytes("note.md")).toEqual(expected);
      expect((await b.runtime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
      expect([...a.conflicts, ...b.conflicts]).toEqual([]);
    });

    it("catches up after offline edits", async () => {
      await seed();
      await a.write("note.md", "offline content\n");
      await a.write("new.md", "new offline file\n");
      await syncInOrder(a, b);
      expect(await b.snapshot()).toEqual(await a.snapshot());
      await stable();
    });

    it("recovers an interrupted download before a scan can upload a partial note", async () => {
      const path = "note.md";
      const original = "Title\n\nKeep this paragraph.\n";
      const complete = original + "Remote addition.\n";
      await seed(path, original);
      await a.write(path, complete);
      await a.connect();
      await settle(a);

      const uploads = b.network.uploads.length;
      const interrupted = vi.spyOn(b.vault, "writeText").mockImplementationOnce(async (name) => {
        // Conditional writes leave the original intact. The legacy writer may leave a prefix.
        if (legacy) await b.vault.writeBinary(name, new TextEncoder().encode("Title\n"));
        throw new Error("interrupted note write");
      });
      try {
        await b.connect();
        await expect
          .poll(() => b.errors.some((error) => String(error).includes("interrupted note write")))
          .toBe(true);
        await b.disconnect();
      } finally {
        interrupted.mockRestore();
      }

      b.errors.length = 0;
      await b.runtime.reconcileOnce();
      await b.connect();
      await settle(b, a);
      expect(await b.vault.readText(path)).toBe(complete);
      expect(await a.vault.readText(path)).toBe(complete);
      expect(b.network.uploads).toHaveLength(uploads);
      expect(await b.store.getCursor()).toBe(await a.store.getCursor());
    });

    for (const reversed of [false, true]) {
      const order = reversed ? "B then A" : "A then B";
      it(`merges independent text edits (${order})`, async () => {
        await seedMergeBase();
        await a.write("note.md", "ONE\ntwo\nthree\n");
        await b.write("note.md", "one\ntwo\nTHREE\n");
        await syncInOrder(...(reversed ? ([b, a] as const) : ([a, b] as const)));
        expect(await a.vault.readText("note.md")).toBe("ONE\ntwo\nTHREE\n");
        expect(await b.snapshot()).toEqual(await a.snapshot());
        expect([...a.conflicts, ...b.conflicts]).toEqual([]);
        await stable();
      });

      for (const binary of [false, true])
        it(`preserves overlapping ${binary ? "binary" : "text"} edits (${order})`, async () => {
          const path = binary ? "image.png" : "note.md";
          await seed(path);
          const left = binary
            ? new Uint8Array([0, 255, 1, 128])
            : new TextEncoder().encode("left edit\n");
          const right = binary
            ? new Uint8Array([0, 254, 2, 129])
            : new TextEncoder().encode("right edit\n");
          await a.write(path, left);
          await b.write(path, right);
          const first = reversed ? b : a,
            second = reversed ? a : b;
          await syncInOrder(first, second);
          expect(await second.vault.readBytes(path)).toEqual(reversed ? right : left);
          const copies = (await second.vault.listFiles()).filter((file) => file.path !== path);
          expect(copies).toHaveLength(1);
          expect(await copies[0].readBytes()).toEqual(reversed ? left : right);
          if (legacy) {
            expect(second.conflicts).toHaveLength(1);
            expect((await first.vault.listFiles()).map((file) => file.path)).toEqual([path]);
          } else {
            expect(copies[0].path).toContain(" (conflict ");
            expect(await first.snapshot()).toEqual(await second.snapshot());
          }
          await stable();
        });

      it(`preserves an edit racing with deletion (${order})`, async () => {
        await seed();
        await a.remove("note.md");
        await b.write("note.md", "must survive deletion race\n");
        await syncInOrder(...(reversed ? ([b, a] as const) : ([a, b] as const)));
        if (!reversed) {
          expect(await a.vault.exists("note.md")).toBe(false);
          expect(await b.vault.exists("note.md")).toBe(false);
          const copies = await b.vault.listFiles();
          expect(copies).toHaveLength(1);
          expect(await b.vault.readText(copies[0].path)).toBe("must survive deletion race\n");
        } else {
          expect(await a.vault.readText("note.md")).toBe("must survive deletion race\n");
          expect(await b.snapshot()).toEqual(await a.snapshot());
        }
        await stable();
      });

      it(`preserves identity and content for rename versus edit (${order})`, async () => {
        await seed();
        const entryId = await a.runtime.getEntryIdForPath("note.md");
        await a.rename("note.md", "moved.md");
        await b.write("note.md", "edited during rename\n");
        await syncInOrder(...(reversed ? ([b, a] as const) : ([a, b] as const)));
        const first = reversed ? b : a;
        const second = reversed ? a : b;
        const canonicalPath = await first.runtime.getPathForEntryId(entryId!);
        expect(canonicalPath).toBe(legacy && reversed ? "note.md" : "moved.md");
        expect(await second.runtime.getPathForEntryId(entryId!)).toBe(canonicalPath);
        const contents = await Promise.all(
          (await second.vault.listFiles()).map((file) => second.vault.readText(file.path)),
        );
        expect(contents.sort()).toEqual(
          legacy ? ["edited during rename\n", "one\ntwo\nthree\n"] : ["edited during rename\n"],
        );
        expect((await first.vault.listFiles()).map((file) => file.path)).toEqual([canonicalPath!]);
        await stable();
      });
    }

    it("deduplicates identical concurrent edits", async () => {
      await seed();
      await a.write("note.md", "same\n");
      await b.write("note.md", "same\n");
      await syncInOrder(a, b);
      expect(await b.snapshot()).toEqual(await a.snapshot());
      expect([...a.conflicts, ...b.conflicts]).toEqual([]);
      expect(await b.vault.listFiles()).toHaveLength(1);
      await stable();
    });

    it("preserves different files independently created at the same path", async () => {
      await a.write("same.md", "left\n");
      await b.write("same.md", "right\n");
      if (!legacy) {
        // A different entry ID cannot claim an occupied name. Resume once it is free.
        await a.connect();
        await settle(a);
        await b.connect();
        await b.runtime.syncNow();
        expect(await b.vault.readText("same.md")).toBe("right\n");
        expect(await b.runtime.hasPendingMutations()).toBe(true);
        await b.rename("same.md", "other.md");
        await settle(b, a);
      } else {
        await syncInOrder(a, b);
      }
      const contents = await Promise.all(
        (await b.vault.listFiles()).map((file) => b.vault.readText(file.path)),
      );
      expect(contents.sort()).toEqual(["left\n", "right\n"]);
      await stable();
    });

    it("rebases after a real stale revision rejection and retries the encrypted commit", async () => {
      await seedMergeBase();
      await a.write("note.md", "ONE\ntwo\nthree\n");
      await b.write("note.md", "one\ntwo\nTHREE\n");
      const gate = b.network.holdNextCommit();
      try {
        await b.connect();
        const syncing = b.runtime.syncNow();
        await expect.poll(() => gate.hasReached(), { timeout: 10_000 }).toBe(true);
        await a.connect();
        await settle(a);
        gate.release();
        await syncing;
        await settle(b, a);
        const results = b.network.received.flatMap((text) => JSON.parse(text).results ?? []);
        expect(results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ status: "rejected", code: "stale_revision" }),
          ]),
        );
        expect(await a.vault.readText("note.md")).toBe("ONE\ntwo\nTHREE\n");
        expect(await b.snapshot()).toEqual(await a.snapshot());
        await stable();
      } finally {
        gate.release();
      }
    });

    for (const failure of ["wrong key", "tampered blob"] as const)
      it(`rejects ${failure} without losing local data or skipping the update`, async () => {
        await seed();
        const before = await b.snapshot();
        const checkpoint = await b.store.readSyncConnection();
        await a.write("note.md", "remote replacement\n");
        await a.connect();
        await settle(a);
        if (failure === "wrong key") b.key = crypto.getRandomValues(new Uint8Array(32));
        else b.network.tamperBlob = true;
        await b.connect();
        await b.runtime.syncNow();
        await expect.poll(() => b.errors.length).toBeGreaterThan(0);
        expect(await b.snapshot()).toEqual(before);
        expect((await b.store.readSyncConnection())?.lastPulledCursor).toBe(
          checkpoint?.lastPulledCursor,
        );
        await b.disconnect();
        b.key = await remote.unlock();
        b.network.tamperBlob = false;
        b.errors.length = 0;
        await b.connect();
        await settle(b);
        expect(await b.vault.readText("note.md")).toBe("remote replacement\n");
        await stable();
      });
  },
);
