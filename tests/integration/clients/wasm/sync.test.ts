import { onTestFinished, describe, expect, test, vi } from "bun:test";
import { signUp } from "@synch/sync-testkit/account";
import { expectSubmittedUpload } from "../../../harness/observations";
import { seedLegacy } from "../../../harness/legacy";
import { startUpgradeServer } from "@synch/sync-testkit/server";
import { syncAndSettle, SyncWorld } from "../../../harness/world";
import { sharedScenarios } from "../../../contracts/typescript/runner";
import { runScenario } from "./wasm-scenario";
import { recordPass } from "../../../contracts/typescript/coverage";
import { suiteAccount, testRuntimes } from "../../../harness/server";

const runtimes = testRuntimes();

test.runIf(runtimes.includes("self-host"))("upgrades existing replicas with remote moves and offline edits", async () => {
  const server = await startUpgradeServer();
  let world: SyncWorld | undefined;
  onTestFinished(async () => {
    try { await world?.close(); } finally { await server.close(); }
  });
  world = await SyncWorld.pair(server.baseUrl, await signUp(server.baseUrl));
  const { a, b } = world;
  await world.seed({ "move.md": "original", "edit.md": "original", "merge.md": "one\ntwo\nthree\n" });

  await a.rename("move.md", "moved.md");
  await a.rename("edit.md", "edited.md");
  await a.write("edited.md", "updated");
  await a.write("merge.md", "ONE\ntwo\nthree\n");
  await b.write("merge.md", "one\ntwo\nTHREE\n");
  await server.upgrade();
  await world.syncInOrder(a, b);
  for (const device of [a, b]) {
    expect(await device.vault.readText("moved.md")).toBe("original");
    expect(await device.vault.readText("edited.md")).toBe("updated");
    expect(await device.vault.readText("merge.md")).toBe("ONE\ntwo\nTHREE\n");
    expect(await device.runtime.hasPendingMutations()).toBe(false);
    expect(await device.runtime.getEntryIdForPath("move.md")).toBeFalsy();
    expect(await device.runtime.getEntryIdForPath("edit.md")).toBeFalsy();
  }
});

describe.each([...runtimes, ...(runtimes.includes("self-host") ? ["legacy" as const] : [])])("encrypted sync (%s, Wasm + Wasm)", runtime => {
  const legacy = runtime === "legacy";
  const account = suiteAccount(runtime);
  // Only the local server and login are shared. A failed test reports and
  // closes its own devices, even while another case is still syncing.
  const it = test.extend<{ world: SyncWorld }>({
    world: async ({ task }, use) => {
      const { baseUrl, cookie, logs } = account();
      const world = await SyncWorld.pair(baseUrl, cookie);
      try {
        await use(world);
        if (task.result.state === "fail") {
          console.error(JSON.stringify(await world.debug(), null, 2));
          console.error(logs());
        }
      } finally {
        await world.close();
      }
    },
  }).concurrent;

  function seed(world: SyncWorld, path = "note.md", content: string | Uint8Array = "one\ntwo\nthree\n") {
    return world.seed({ [path]: content });
  }
  async function seedMergeBase(world: SyncWorld, content = "one\ntwo\nthree\n") {
    if (legacy) return seed(world, "note.md", content);
    // Converting a legacy file retains the exact base even for rapid edits.
    await seedLegacy(account().baseUrl, world.remote, { "note.md": new TextEncoder().encode(content) });
    await world.a.runtime.pullOnlyOnce();
    await world.b.runtime.pullOnlyOnce();
  }

  it("round-trips text and binary, rename and delete, with ciphertext on the wire", async ({ world }) => {
    const { a, b } = world;
    const secret = "private-note-body-40adbbad\n";
    const path = "private-folder-93734/private-note.md";
    await a.connect(); await b.connect();
    await a.write(path, secret);
    await a.write("image.png", new Uint8Array([0, 255, 23, 0, 14]));
    await syncAndSettle(a, b);
    expect(await b.vault.readText(path)).toBe(secret);
    expect(await b.vault.readBytes("image.png")).toEqual(new Uint8Array([0, 255, 23, 0, 14]));
    const commits = a.network.sent.map(text => JSON.parse(text)).filter(frame => frame.type === "commit_mutations");
    expect(commits.length).toBeGreaterThan(0);
    for (const mutation of commits.flatMap(frame => frame.mutations)) {
      expect(!!mutation.contentRef).toBe(!legacy);
    }
    expect(a.fileEvents).toContainEqual(expect.objectContaining({ type: "file_sync_completed", direction: "upload" }));
    expect(b.fileEvents).toContainEqual(expect.objectContaining({ type: "file_sync_completed", direction: "download" }));
    expect(a.network.uploads.length).toBeGreaterThan(0);
    expect(b.network.downloads).toEqual(expect.arrayContaining(a.network.uploads));
    for (const text of [...a.network.sent, ...b.network.received, ...a.network.uploads.map(bytes => new TextDecoder().decode(bytes))]) {
      expect(text).not.toContain(path);
      expect(text).not.toContain(secret.trim());
    }
    const id = await a.runtime.getEntryIdForPath(path);
    const uploads = a.network.uploads.length;
    await a.rename(path, "renamed.md");
    await a.rename("image.png", "Archive/image.png");
    await syncAndSettle(a, b);
    expect(a.network.uploads).toHaveLength(uploads);
    expect(await b.vault.readBytes("Archive/image.png")).toEqual(new Uint8Array([0, 255, 23, 0, 14]));
    expect(await b.runtime.getEntryIdForPath("renamed.md")).toBe(id);
    expect(await b.vault.exists(path)).toBe(false);
    await a.write("renamed.md", "updated\n");
    await syncAndSettle(a, b);
    expect(await b.vault.readText("renamed.md")).toBe("updated\n");
    await a.remove("renamed.md"); await a.remove("Archive/image.png");
    await syncAndSettle(a, b);
    await world.expectFiles({});
    await world.resyncAndExpectStable();
  });

  it("skips excluded attachment and folder downloads and catches up when the device reconnects at the same cursor", async ({ world }) => {
    const { a, b } = world;
    b.updateFileRules({ includePdf: false, excludedFolders: ["Archive"] });
    await a.connect();
    await a.write("paper.pdf", "desktop PDF");
    await a.write("Archive/notes.md", "archived");
    await a.write("today.md", "visible");
    await syncAndSettle(a);
    await b.connect();
    await syncAndSettle(b);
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

  it("keeps a phone edit through a failed inclusion scan and a subsequent realtime update", async ({ world }) => {
    const { a, b } = world;
    await seed(world, "paper.pdf", "base");
    b.updateFileRules({ includePdf: false });
    await a.connect();
    await a.write("paper.pdf", "desktop edit");
    await syncAndSettle(a);
    await b.connect();
    await syncAndSettle(b);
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
    await syncAndSettle(a);
    await expect.poll(() => b.errors.some((error) => String(error).includes("disk read failed"))).toBe(true);
    expect(await b.vault.readText("paper.pdf")).toBe("phone-only edit");
    expect(b.network.downloads).toHaveLength(downloads);
    faultyDisk.mockRestore();
    b.errors.length = 0;
    await b.runtime.transferNow();
    await expect.poll(() => b.vault.readText("paper.pdf")).toBe("desktop edit");
    const copies = (await b.vault.listFiles()).filter((file) => file.path.includes(legacy ? ".sync-conflict-" : " (conflict "));
    expect(await Promise.all(copies.map((file) => b.vault.readText(file.path)))).toEqual(["phone-only edit"]);
  });

  it.runIf(!legacy)("keeps both local files when an excluded rename still owns the original remote path", async ({ world }) => {
    const { a, b } = world;
    await seed(world, "a.pdf", "original");
    await b.rename("a.pdf", "Archive/a.pdf");
    await b.write("a.pdf", "replacement");
    b.updateFileRules({ excludedFolders: ["Archive"] });
    await b.connect();
    await b.runtime.transferNow();
    expect(await b.runtime.hasPendingMutations()).toBe(true);
    expect(await b.vault.readText("Archive/a.pdf")).toBe("original");
    expect(await b.vault.readText("a.pdf")).toBe("replacement");
    expect(await a.vault.readText("a.pdf")).toBe("original");

    await b.disconnect();
    b.errors.length = 0;
    await b.rename("a.pdf", "replacement.pdf");
    b.updateFileRules({ excludedFolders: [] });
    await world.syncInOrder(b, a);
    expect(await a.vault.readText("Archive/a.pdf")).toBe("original");
    expect(await a.vault.readText("replacement.pdf")).toBe("replacement");
    expect(await b.snapshot()).toEqual(await a.snapshot());
  });

  it.runIf(legacy)("syncs the replacement at a reused path while its original file is excluded", async ({ world }) => {
    const { a, b } = world;
    await seed(world, "a.pdf", "original");
    await b.rename("a.pdf", "Archive/a.pdf");
    await b.write("a.pdf", "replacement");
    b.updateFileRules({ excludedFolders: ["Archive"] });
    await world.syncInOrder(b, a);
    expect(await a.vault.readText("a.pdf")).toBe("replacement");
    expect(await a.vault.exists("Archive/a.pdf")).toBe(false);
    expect(await b.vault.readText("Archive/a.pdf")).toBe("original");

    b.updateFileRules({ excludedFolders: [] });
    await syncAndSettle(b, a);
    expect(await a.vault.readText("Archive/a.pdf")).toBe("original");
    expect(await a.vault.readText("a.pdf")).toBe("replacement");
    expect(b.conflicts).toEqual([]);
  });

  it("preserves Markdown bytes and the BOM through download, scan and text merge", async ({ world }) => {
    const { a, b } = world;
    const encode = (text: string) => new TextEncoder().encode(text);
    await seedMergeBase(world, "\uFEFFone\ntwo\nthree\n");
    expect((await b.runtime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
    await a.write("note.md", encode("\uFEFFONE\ntwo\nthree\n"));
    // The local edit reaches disk before the receiving device delivers its event.
    await b.vault.writeBinary("note.md", encode("\uFEFFone\ntwo\nTHREE\n"));
    await world.syncInOrder(a, b);
    const expected = encode("\uFEFFONE\ntwo\nTHREE\n");
    expect(await a.vault.readBytes("note.md")).toEqual(expected);
    expect(await b.vault.readBytes("note.md")).toEqual(expected);
    expect((await b.runtime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
    expect([...a.conflicts, ...b.conflicts]).toEqual([]);
  });

  it("catches up after offline edits", async ({ world }) => {
    const { a, b } = world;
    await seed(world);
    await a.write("note.md", "offline content\n");
    await a.write("new.md", "new offline file\n");
    await world.syncInOrder(a, b);
    await world.expectFiles({ "note.md": "offline content\n", "new.md": "new offline file\n" });
    await world.resyncAndExpectStable();
  });

  it("checks expected contents and detects missed saves and deletes even when the vaults match", async ({ world }) => {
    const { a, b } = world;
    const ids = await world.seed({ "note.md": "before" });
    await expect(world.expectFiles({ "note.md": "edited" })).rejects.toThrow("note.md");
    // Both disks changed before either watcher delivered an event.
    await a.vault.writeText("note.md", "edited");
    await b.vault.writeText("note.md", "edited");
    await expect(world.expectFiles({ "note.md": "edited" })).rejects.toThrow("note.md");
    await a.vault.remove("note.md");
    await b.vault.remove("note.md");
    await expect(world.expectFiles({})).rejects.toThrow("note.md");
    for (const device of [a, b]) {
      expect(await device.snapshot()).toEqual({});
      expect(await device.runtime.getEntryIdForPath("note.md")).toBe(ids.get("note.md")!);
    }
  });

  it("detects a missed save on a newly joined device before another sync can repair it", async ({ world }) => {
    const { a } = world;
    await world.seed({ "note.md": "before" });
    const fresh = await world.join();
    await fresh.vault.writeText("note.md", "edited");
    await expect(world.join()).rejects.toThrow("stale file contents at note.md");
    await expect(world.resyncAndExpectStable()).rejects.toThrow("stale file contents at note.md");
    expect(await fresh.vault.readText("note.md")).toBe("edited");
    expect(await a.vault.readText("note.md")).toBe("before");
  });

  it("refuses to join or rescan over an unnoticed new file", async ({ world }) => {
    await world.seed({ "note.md": "published" }, { connected: true });
    const { a, b } = world;
    const cursor = await b.store.getCursor();
    const uploads = b.network.uploads.length, commits = b.network.commitSizes.length;
    await b.vault.writeText("draft.md", "unsent");
    await expect(world.join()).rejects.toThrow("missing local entry at draft.md");
    await expect(world.resyncAndExpectStable()).rejects.toThrow("missing local entry at draft.md");
    expect(await a.vault.exists("draft.md")).toBe(false);
    expect(await b.vault.readText("draft.md")).toBe("unsent");
    expect(await b.store.getCursor()).toBe(cursor);
    expect(b.network.uploads).toHaveLength(uploads);
    expect(b.network.commitSizes).toHaveLength(commits);
  });

  it("rejects duplicate and replaced devices before syncing the first", async ({ world }) => {
    const { a } = world;
    let { b } = world;
    await world.seed({ "note.md": "before" });
    const previous = b;
    b = await world.reopen(b);
    await a.write("note.md", "offline");
    const commits = a.network.commitSizes;
    await expect(world.syncInOrder(a, a)).rejects.toThrow("two different devices");
    await expect(world.syncInOrder(a, b, a)).rejects.toThrow("two different devices");
    await expect(world.syncInOrder(a, previous)).rejects.toThrow("two different devices");
    expect(a.network.commitSizes).toEqual(commits);
    expect(await b.vault.readText("note.md")).toBe("before");
    await world.syncInOrder(a, b);
    await world.expectFiles({ "note.md": "offline" });
  });

  it("detects a stalled automatic update before manual sync recovers it", async ({ world }) => {
    const { a, b } = world;
    await world.seed({ "note.md": "before" }, { connected: true });
    const target = await b.store.getCursor() + 1;
    await a.vault.writeText("note.md", "after");
    await expect(world.waitForAutomaticSync(target, 100)).rejects.toThrow("expected idle at cursor");
    expect(await b.vault.readText("note.md")).toBe("before");
    await a.runtime.syncNow();
    await world.waitForAutomaticSync(target);
    await world.expectFiles({ "note.md": "after" });
  });

  for (const scenario of sharedScenarios) {
    it.runIf(!legacy || scenario.legacy)(`shared sync / ${scenario.name}`, async ({ world }) => {
      await runScenario(world, scenario);
      recordPass(runtime, scenario.name);
    });
  }

  for (const operation of ["edit", "rename", "delete"] as const) {
    it.runIf(!legacy)(`recovers a committed upload after a lost reply and a peer ${operation}`, async ({ world }) => {
      const { a, b } = world;
      const baseRevision = operation === "delete" ? 1 : 0;
      if (baseRevision) await world.seed({ "note.md": "original" });
      const start = a.network.sent.length;
      await a.write("note.md", "submitted");
      const { lost, result } = await a.network.controls.loseCommitReply(() => a.runtime.syncOnce(undefined));
      expect(lost).toBe(1);
      expect(result.complete).toBe(false);
      const sent = a.network.sent.slice(start).map(text => JSON.parse(text)).find(frame => frame.type === "commit_mutations").mutations[0];
      const [[saved]] = await a.store.readEntries(["all"]);
      expect(saved).toMatchObject({
        entryId: sent.entryId, baseRevision, localPath: "note.md",
        pendingMutationId: sent.mutationId,
        pendingEncryptedMetadata: sent.encryptedMetadata,
        pendingV3: { contentRef: sent.contentRef },
      });
      expectSubmittedUpload(saved, "v3");
      expect(await a.runtime.hasPendingMutations()).toBe(true);
      const reopened = await world.reopen(a);
      await b.connect();
      await syncAndSettle(b);
      expect(await b.vault.readText("note.md")).toBe("submitted");
      const expected: Record<string, string> = {};
      if (operation === "edit") {
        await b.write("note.md", "peer edit");
        expected["note.md"] = "peer edit";
      } else if (operation === "rename") {
        await b.rename("note.md", "other.md");
        expected["other.md"] = "submitted";
      } else {
        await b.remove("note.md");
      }
      await syncAndSettle(b);

      await world.syncInOrder(reopened, b);
      await world.expectFiles(expected, baseRevision + 2);
      if (operation !== "delete") {
        const path = operation === "rename" ? "other.md" : "note.md";
        expect((await reopened.store.getEntryByPath(path))?.entryId).toBe(sent.entryId);
      }
      await world.resyncAndExpectStable();
    });
  }

  it.runIf(legacy)("keeps a second save in a local conflict copy after losing the first reply", async ({ world }) => {
    const { a } = world;
    let { b } = world;
    await world.seed({ "note.md": "before" });
    const cursor = await a.store.getCursor();
    await b.write("note.md", "first save");
    const { lost, result } = await b.network.controls.loseCommitReply(() => b.runtime.syncOnce(undefined));
    expect(lost).toBe(1);
    expect(result.complete).toBe(false);
    b = await world.reopen(b);
    await b.write("note.md", "second save");
    await world.syncInOrder(b, a);
    expect(await a.store.getCursor()).toBe(cursor + 1);
    expect((await a.vault.listFiles()).map(file => file.path)).toEqual(["note.md"]);
    expect(await a.vault.readText("note.md")).toBe("first save");
    expect(await b.vault.readText("note.md")).toBe("first save");
    const copies = (await b.vault.listFiles()).filter(file => file.path.includes(".sync-conflict-"));
    expect(await Promise.all(copies.map(file => b.vault.readText(file.path)))).toEqual(["second save"]);
    await world.join();
    await world.resyncAndExpectStable();
  });

  it("recovers an interrupted download before a scan can upload a partial note", async ({ world }) => {
    const { a, b } = world;
    const path = "note.md";
    const original = "Title\n\nKeep this paragraph.\n";
    const complete = original + "Remote addition.\n";
    await seed(world, path, original);
    await a.write(path, complete);
    await a.connect();
    await syncAndSettle(a);

    const uploads = b.network.uploads.length;
    const interrupted = vi.spyOn(b.vault, "writeText").mockImplementationOnce(async (name) => {
      // Conditional writes leave the original intact. The legacy writer may leave a prefix.
      if (legacy) await b.vault.writeBinary(name, new TextEncoder().encode("Title\n"));
      throw new Error("interrupted note write");
    });
    try {
      await b.connect();
      await expect.poll(() => b.errors.some((error) => String(error).includes("interrupted note write"))).toBe(true);
      await b.disconnect();
    } finally {
      interrupted.mockRestore();
    }

    b.errors.length = 0;
    await b.runtime.reconcileOnce();
    await b.connect();
    await syncAndSettle(b, a);
    expect(await b.vault.readText(path)).toBe(complete);
    expect(await a.vault.readText(path)).toBe(complete);
    expect(b.network.uploads).toHaveLength(uploads);
    expect(await b.store.getCursor()).toBe(await a.store.getCursor());
  });

  for (const reversed of [false, true]) {
    const order = reversed ? "B then A" : "A then B";
    it(`merges independent text edits (${order})`, async ({ world }) => {
      const { a, b } = world;
      await seedMergeBase(world);
      await a.write("note.md", "ONE\ntwo\nthree\n");
      await b.write("note.md", "one\ntwo\nTHREE\n");
      await world.syncInOrder(...(reversed ? [b, a] as const : [a, b] as const));
      expect(await a.vault.readText("note.md")).toBe("ONE\ntwo\nTHREE\n");
      expect(await b.snapshot()).toEqual(await a.snapshot());
      expect([...a.conflicts, ...b.conflicts]).toEqual([]);
      await world.resyncAndExpectStable();
    });

    for (const binary of [false, true]) it(`preserves overlapping ${binary ? "binary" : "text"} edits (${order})`, async ({ world }) => {
      const { a, b } = world;
      const path = binary ? "image.png" : "note.md";
      await seed(world, path);
      const left = binary ? new Uint8Array([0, 255, 1, 128]) : new TextEncoder().encode("left edit\n");
      const right = binary ? new Uint8Array([0, 254, 2, 129]) : new TextEncoder().encode("right edit\n");
      await a.write(path, left); await b.write(path, right);
      const first = reversed ? b : a, second = reversed ? a : b;
      await world.syncInOrder(first, second);
      expect(await second.vault.readBytes(path)).toEqual(reversed ? right : left);
      const copies = (await second.vault.listFiles()).filter(file => file.path !== path);
      expect(copies).toHaveLength(1);
      expect(await copies[0].readBytes()).toEqual(reversed ? left : right);
      if (legacy) {
        expect(second.conflicts).toHaveLength(1);
        expect((await first.vault.listFiles()).map(file => file.path)).toEqual([path]);
      } else {
        expect(copies[0].path).toContain(" (conflict ");
        expect(await first.snapshot()).toEqual(await second.snapshot());
      }
      await world.resyncAndExpectStable();
    });

    it(`preserves an edit racing with deletion (${order})`, async ({ world }) => {
      const { a, b } = world;
      await seed(world);
      await a.remove("note.md");
      await b.write("note.md", "must survive deletion race\n");
      await world.syncInOrder(...(reversed ? [b, a] as const : [a, b] as const));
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
      await world.resyncAndExpectStable();
    });

    it(`preserves identity and content for rename versus edit (${order})`, async ({ world }) => {
      const { a, b } = world;
      await seed(world);
      const entryId = await a.runtime.getEntryIdForPath("note.md");
      await a.rename("note.md", "moved.md");
      await b.write("note.md", "edited during rename\n");
      await world.syncInOrder(...(reversed ? [b, a] as const : [a, b] as const));
      const first = reversed ? b : a;
      const second = reversed ? a : b;
      const canonicalPath = await first.runtime.getPathForEntryId(entryId!);
      expect(canonicalPath).toBe(legacy && reversed ? "note.md" : "moved.md");
      expect(await second.runtime.getPathForEntryId(entryId!)).toBe(canonicalPath);
      const contents = await Promise.all((await second.vault.listFiles()).map(file => second.vault.readText(file.path)));
      expect(contents.sort()).toEqual(legacy ? ["edited during rename\n", "one\ntwo\nthree\n"] : ["edited during rename\n"]);
      expect((await first.vault.listFiles()).map(file => file.path)).toEqual([canonicalPath!]);
      await world.resyncAndExpectStable();
    });
  }

  it("deduplicates identical concurrent edits", async ({ world }) => {
    const { a, b } = world;
    await seed(world);
    await a.write("note.md", "same\n"); await b.write("note.md", "same\n");
    await world.syncInOrder(a, b);
    await world.expectFiles({ "note.md": "same\n" });
    expect([...a.conflicts, ...b.conflicts]).toEqual([]);
    await world.resyncAndExpectStable();
  });

  it("preserves different files independently created at the same path", async ({ world }) => {
    const { a, b } = world;
    await a.write("same.md", "left\n"); await b.write("same.md", "right\n");
    if (legacy) {
      await world.syncInOrder(a, b);
      const contents = await Promise.all((await b.vault.listFiles()).map(file => b.vault.readText(file.path)));
      expect(contents.sort()).toEqual(["left\n", "right\n"]);
    } else {
      await a.connect(); await syncAndSettle(a);
      const original = await a.runtime.getEntryIdForPath("same.md");
      if (!original) throw new Error("Missing original file identity");
      await b.connect(); await b.runtime.transferNow();
      const copy = (await b.vault.listFiles()).find(file => file.path.startsWith("same (conflict "));
      if (!copy) throw new Error("Missing local conflict copy");
      expect(await b.vault.readText("same.md")).toBe("left\n");
      expect(await b.vault.readText(copy.path)).toBe("right\n");
      expect(await b.runtime.hasPendingMutations()).toBe(false);
      await syncAndSettle(a);
      const ids = await world.expectFiles({ "same.md": "left\n", [copy.path]: "right\n" }, 2);
      expect(ids.get("same.md")).toBe(original);
    }
    await world.resyncAndExpectStable();
  });

  it("rebases after a real stale revision rejection and retries the encrypted commit", async ({ world }) => {
    const { a, b } = world;
    await seedMergeBase(world);
    await a.write("note.md", "ONE\ntwo\nthree\n");
    await b.write("note.md", "one\ntwo\nTHREE\n");
    await b.network.controls.during("commit", async () => {
      await b.connect();
      await b.runtime.transferNow();
    }, async () => {
      await a.connect();
      await syncAndSettle(a);
    });
    await syncAndSettle(b, a);
    const results = b.network.received.flatMap(text => JSON.parse(text).results ?? []);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ status: "rejected", code: "stale_revision" })]));
    expect(await a.vault.readText("note.md")).toBe("ONE\ntwo\nTHREE\n");
    expect(await b.snapshot()).toEqual(await a.snapshot());
    await world.resyncAndExpectStable();
  });

  for (const failure of ["wrong key", "tampered blob"] as const) it(`rejects ${failure} without losing local data or skipping the update`, async ({ world }) => {
    const { a, b } = world;
    await seed(world);
    const before = await b.snapshot();
    const checkpoint = await b.store.readSyncConnection();
    await a.write("note.md", "remote replacement\n");
    await a.connect(); await syncAndSettle(a);
    if (failure === "wrong key") b.key = crypto.getRandomValues(new Uint8Array(32));
    else b.network.tamperBlob = true;
    await b.connect();
    await b.runtime.transferNow();
    await expect.poll(() => b.errors.length).toBeGreaterThan(0);
    expect(await b.snapshot()).toEqual(before);
    expect((await b.store.readSyncConnection())?.lastPulledCursor).toBe(checkpoint?.lastPulledCursor);
    await b.disconnect();
    b.key = await world.remote.unlock(); b.network.tamperBlob = false; b.errors.length = 0;
    await b.connect(); await syncAndSettle(b);
    expect(await b.vault.readText("note.md")).toBe("remote replacement\n");
    await world.resyncAndExpectStable();
  });
});
