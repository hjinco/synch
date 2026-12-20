import { createTestSyncStore } from "@synch/sync-runtime/testing";
import { createVault, signUpSession, type TestVault } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import { sample } from "../harness/sample";
import { cli } from "./cli";
import { seedLegacy } from "./legacy";
import { digest, wasm } from "./wasm";

let server: TestServer;
let session: Awaited<ReturnType<typeof signUpSession>>;
beforeAll(async () => {
  server = await startServer("self-host");
  session = await signUpSession(server.baseUrl);
});
afterAll(async () => {
  await server?.close();
});

async function seedNote(remote: TestVault) {
  const sender = await wasm(server.baseUrl, remote);
  sender.vault.seedText("note.md", "remote");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await sender.close();
}

async function replica(remote: TestVault) {
  const peer = await wasm(server.baseUrl, remote);
  const { network } = peer.device;
  const request = network.httpClient.request.bind(network.httpClient);
  const transfers: string[] = [];
  network.httpClient.request = async (input) => {
    // Manifest readers may acquire and release a read lease.
    if (input.url.includes("/v1/sync/transfers/")) transfers.push(input.url);
    return request(input);
  };
  function expectReadOnly() {
    expect(transfers).toEqual([]);
    expect(network.uploads).toHaveLength(0);
    const sent = network.sent.map((text) => JSON.parse(text).type);
    expect(sent).toContain("list_entry_states");
    expect(sent).not.toContain("commit_mutations");
  }
  return { ...peer, expectReadOnly };
}

it("pulls whole, block and manifest roots on both isolated hosts without scanning local files", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  await seedLegacy(server.baseUrl, remote, { "legacy.md": new TextEncoder().encode("from v2") });
  const sender = await wasm(server.baseUrl, remote);
  const bytes = sample();
  sender.vault.seedText("note.md", "from v3");
  sender.vault.seedFile("large.png", bytes);
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await sender.close();

  const native = await cli(server.baseUrl, session.bearer, remote.id);
  await native.write("private.md", "local");
  expect(await native.pull()).toBe(3);
  expect(await native.text("legacy.md")).toBe("from v2");
  expect(await native.note()).toBe("from v3");
  expect(await native.digest()).toBe(digest(bytes));
  expect(await native.text("private.md")).toBe("local");
  expect(await native.pull()).toBe(3);

  const peer = await replica(remote);
  peer.vault.seedText("private.md", "local");
  await peer.device.runtime.pullOnlyOnce();
  expect(await peer.vault.readText("legacy.md")).toBe("from v2");
  expect(await peer.vault.readText("note.md")).toBe("from v3");
  expect(digest(await peer.vault.readBytes("large.png"))).toBe(digest(bytes));
  expect(await peer.vault.readText("private.md")).toBe("local");
  const [rows] = await peer.store.readEntries(["all"]);
  expect(rows).toHaveLength(3);
  expect(rows.map((row) => row.baseV3?.contentRef?.rootKind)).toEqual(
    expect.arrayContaining(["block", "manifest", "whole"]),
  );
  expect(await peer.store.listDirtyEntries()).toEqual([]);
  await peer.device.runtime.pullOnlyOnce();
  expect(await peer.store.getCursor()).toBe(3);
  peer.expectReadOnly();
  peer.check();
});

it("keeps an untracked destination on both hosts and retries from the gap", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  await seedNote(remote);

  const native = await cli(server.baseUrl, session.bearer, remote.id);
  await native.write("note.md", "untracked");
  expect(await native.pull("Pull incomplete")).toBe(0);
  expect(await native.note()).toBe("untracked");
  await native.remove("note.md");
  expect(await native.pull()).toBe(1);
  expect(await native.note()).toBe("remote");

  const peer = await replica(remote);
  peer.vault.seedText("note.md", "untracked");
  await expect(peer.device.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
  expect(await peer.vault.readText("note.md")).toBe("untracked");
  expect(await peer.store.getCursor()).toBe(0);
  expect(await peer.store.readEntries(["all"])).toEqual([[]]);
  await peer.vault.remove("note.md");
  await peer.device.runtime.pullOnlyOnce();
  expect(await peer.vault.readText("note.md")).toBe("remote");
  expect(await peer.store.getCursor()).toBe(1);
  peer.expectReadOnly();
  peer.check();
});

it("crosses a page boundary behind a blocked attachment and only downloads the gap on retry", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
  const path = "attachment.png";
  const bytes = Uint8Array.of(1, 2, 3);
  sender.vault.seedFile(path, bytes);
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const notes = Array.from({ length: 100 }, (_, i) => `note-${i}.md`);
  for (const name of notes) sender.vault.seedText(name, name);
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await sender.close();

  const peer = await replica(remote);
  const { network, runtime } = peer.device;
  const request = network.httpClient.request.bind(network.httpClient);
  const downloads: string[] = [];
  network.httpClient.request = async (input) => {
    if (input.url.includes("/v1/sync/roots/")) downloads.push(input.url);
    return request(input);
  };
  peer.vault.seedFile(path, Uint8Array.of(42));
  await expect(runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
  expect(await peer.store.getCursor()).toBe(0);
  expect(await peer.vault.readBytes(path)).toEqual(Uint8Array.of(42));
  expect(network.sent.filter((text) => JSON.parse(text).type === "list_entry_states")).toHaveLength(
    2,
  );
  for (const name of notes) expect(await peer.vault.readText(name)).toBe(name);
  expect(downloads).toHaveLength(notes.length);

  await peer.vault.remove(path);
  await runtime.pullOnlyOnce();
  expect(await peer.store.getCursor()).toBe(101);
  expect(await peer.vault.readBytes(path)).toEqual(bytes);
  expect(downloads).toHaveLength(101);
  expect(new Set(downloads).size).toBe(101);
  peer.expectReadOnly();
  peer.check();
});

it.each(["switch", "cancel", "dispose", "stop auto-sync"] as const)(
  "honors the isolated lifetime during %s",
  async (action) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    await seedNote(remote);
    const peer = await replica(remote);
    const { device, store, vault } = peer;
    const replacement = createTestSyncStore(undefined, null);
    const oldCheckpoint = vi.spyOn(store, "setCursor");
    const newCheckpoint = vi.spyOn(replacement, "setCursor");
    const http = device.network.httpClient;
    const request = http.request.bind(http);
    let interrupted = false;
    let disposing: Promise<void> | undefined;
    http.request = async (input) => {
      const reply = await request(input);
      if (!interrupted && input.url.includes("/objects/") && reply.status === 200) {
        if (action === "switch") {
          await device.runtime.closeStore();
          await device.runtime.attachVault(replacement, remote.id);
        } else if (action === "cancel") {
          peer.budget.dispose(new Error("Cancelled replica"));
        } else if (action === "dispose") {
          // Disposal waits for the very request we are completing.
          disposing = device.runtime.dispose();
        } else {
          device.runtime.stopSession("auto-sync");
        }
        interrupted = true;
      }
      return reply;
    };
    const pull = device.runtime.pullOnlyOnce();
    if (action === "stop auto-sync") {
      await pull;
      expect(await vault.readText("note.md")).toBe("remote");
      expect(await store.getCursor()).toBe(1);
    } else {
      await expect(pull).rejects.toThrow();
      await disposing;
      if (action === "switch") {
        expect(await device.runtime.readLocalVaultId()).toBe(await replacement.readLocalVaultId());
      }
      expect(oldCheckpoint).not.toHaveBeenCalled();
      expect(newCheckpoint).not.toHaveBeenCalled();
      expect(await vault.exists("note.md")).toBe(false);
    }
    expect(interrupted).toBe(true);
    peer.expectReadOnly();
  },
);

it("rejects pending edits before acquiring credentials for an isolated pull", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const { device, store, vault } = await wasm(server.baseUrl, remote);
  vault.seedText("note.md", "pending");
  await device.runtime.reconcileOnce();
  const pending = await store.listDirtyEntries();
  expect(pending).toHaveLength(1);
  const token = vi.spyOn(remote, "token");
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("pending local changes");
  expect(token).not.toHaveBeenCalled();
  expect(device.network.sent).toEqual([]);
  expect(await store.listDirtyEntries()).toEqual(pending);
  expect(await store.getCursor()).toBe(0);
});

it("leaves an interrupted v2 install for normal recovery on a cold replica", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const { device, store } = await wasm(server.baseUrl, remote);
  const entryId = crypto.randomUUID();
  await store.fileWriteJournal.put({
    kind: "download",
    entryId,
    path: "note.md",
    revision: 1,
    remoteUpdatedAt: 3,
    journalId: crypto.randomUUID(),
    createdAt: 4,
    source: null,
    pendingMutationId: null,
    target: { blobId: crypto.randomUUID(), hash: digest(new Uint8Array()) },
  });
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("pending local changes");
  expect(await store.fileWriteJournal.listEntryIds()).toEqual([entryId]);
  expect(await store.getCursor()).toBe(0);
  expect(device.network.uploads).toEqual([]);
});

it("authenticates a v2 deletion on CLI pull and preserves a local edit until retry", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  const native = await cli(server.baseUrl, session.bearer, remote.id);
  const path = "note.md";
  await seedLegacy(
    server.baseUrl,
    remote,
    { [path]: new TextEncoder().encode("original") },
    {
      path,
      async beforeDelete() {
        expect(await native.pull()).toBe(1);
        expect(await native.note()).toBe("original");
        await native.write(path, "modified");
      },
    },
  );
  expect(await native.pull("Pull incomplete")).toBe(1);
  expect(await native.note()).toBe("modified");
  await native.write(path, "original");
  expect(await native.pull()).toBe(2);
  await expect(native.note()).rejects.toMatchObject({ code: "ENOENT" });
});

it("replays only newly included IDs after restart at the same cursor", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
  const path = "Archive/note.md";
  sender.vault.seedText(path, "first");
  sender.vault.seedText("today.md", "visible");
  sender.vault.seedText("paper.pdf", "later");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);

  const peer = await replica(remote);
  peer.device.updateFileRules({ excludedFolders: ["Archive"], includePdf: false });
  await peer.device.runtime.pullOnlyOnce();
  expect(await peer.vault.readText("today.md")).toBe("visible");
  expect(await peer.vault.exists(path)).toBe(false);
  expect(await peer.store.getCursor()).toBe(3);

  await sender.device.write(path, "latest");
  await sender.device.write("Archive/new.md", "new");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await peer.device.runtime.pullOnlyOnce();
  const markers = await peer.store.deferredFiles.list();
  expect(markers).toHaveLength(3);
  expect(markers.find((file) => file.path === path)).toMatchObject({ revision: 2 });
  expect(await peer.store.getCursor()).toBe(5);
  peer.expectReadOnly();
  await peer.close();

  const resumed = await wasm(server.baseUrl, remote, peer.vault, peer.store);
  resumed.device.updateFileRules({ excludedFolders: [], includePdf: false });
  await resumed.device.connect();
  await expect.poll(() => resumed.vault.exists("Archive/new.md")).toBe(true);
  await resumed.device.runtime.drain();
  expect(await resumed.vault.readText(path)).toBe("latest");
  expect(await resumed.vault.readText("Archive/new.md")).toBe("new");
  expect(await resumed.vault.exists("paper.pdf")).toBe(false);
  expect(await resumed.store.getCursor()).toBe(5);
  expect(await resumed.store.deferredFiles.list()).toMatchObject([{ path: "paper.pdf" }]);
  const requests = resumed.device.network.sent
    .map((text) => JSON.parse(text))
    .filter((r) => r.type === "list_entry_states");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({ sinceCursor: 5 });
  expect(requests[1]).toMatchObject({
    sinceCursor: 0,
    targetCursor: 5,
    entryIds: markers
      .filter((file) => file.path.startsWith("Archive/"))
      .map((file) => file.entryId)
      .sort(),
  });
  resumed.check();
});

it("keeps the marker and local bytes when rules change during a replay download", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const path = "Archive/note.md";
  await seedLegacy(server.baseUrl, remote, { [path]: new TextEncoder().encode("remote") });
  const peer = await replica(remote);
  const { device, store, vault } = peer;
  device.updateFileRules({ excludedFolders: ["Archive"] });
  await device.runtime.pullOnlyOnce();
  const markers = await store.deferredFiles.list();
  expect(markers).toMatchObject([{ path, revision: 1 }]);
  device.updateFileRules({ excludedFolders: [] });
  const http = device.network.httpClient;
  const request = http.request.bind(http);
  let changed = false;
  http.request = async (input) => {
    const reply = await request(input);
    if (input.url.includes("/objects/") && reply.status === 200) {
      changed = true;
      device.updateFileRules({ excludedFolders: ["Archive"] });
    }
    return reply;
  };
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow();
  expect(changed).toBe(true);
  expect(await vault.exists(path)).toBe(false);
  expect(await store.getCursor()).toBe(1);
  expect(await store.deferredFiles.list()).toEqual(markers);

  http.request = request;
  vault.seedText(path, "local edit");
  device.updateFileRules({ excludedFolders: [] });
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
  expect(await vault.readText(path)).toBe("local edit");
  expect(await store.deferredFiles.list()).toEqual(markers);
  await vault.remove(path);
  await device.runtime.pullOnlyOnce();
  expect(await vault.readText(path)).toBe("remote");
  expect(await store.deferredFiles.list()).toEqual([]);
  peer.expectReadOnly();
});

it("checkpoints only durable exclusions and retries marker cleanup without downloading twice", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const path = "Archive/note.md";
  await seedLegacy(server.baseUrl, remote, { [path]: new TextEncoder().encode("remote") });
  const { device, store, vault } = await replica(remote);
  device.updateFileRules({ excludedFolders: ["Archive"] });
  vi.spyOn(store.deferredFiles, "put").mockRejectedValueOnce(new Error("marker write failed"));
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("marker write failed");
  expect(await store.getCursor()).toBe(0);
  expect(await store.deferredFiles.list()).toEqual([]);
  await device.runtime.pullOnlyOnce();
  expect(await store.getCursor()).toBe(1);
  device.updateFileRules({ excludedFolders: [] });
  const requests = vi.spyOn(device.network.httpClient, "request");
  vi.spyOn(store.deferredFiles, "remove").mockRejectedValueOnce(new Error("marker removal failed"));
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("marker removal failed");
  expect(await vault.readText(path)).toBe("remote");
  expect(await store.deferredFiles.list()).toHaveLength(1);
  await device.runtime.pullOnlyOnce();
  expect(await store.deferredFiles.list()).toEqual([]);
  expect(requests.mock.calls.filter(([input]) => input.url.includes("/objects/"))).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
  "replays a CLI storage exclusion after the linked folder is removed",
  async () => {
    const remote = await createVault(server.baseUrl, session.cookie);
    if (!session.bearer) throw new Error("Missing local test session");
    const path = "Archive/note.md";
    await seedLegacy(server.baseUrl, remote, { [path]: new TextEncoder().encode("remote") });
    const native = await cli(server.baseUrl, session.bearer, remote.id);
    await native.linkOutside("Archive");
    expect(await native.pull()).toBe(1);
    await expect(native.text(path)).rejects.toMatchObject({ code: "ENOENT" });
    await native.remove("Archive");
    expect(await native.pull()).toBe(1);
    expect(await native.text(path)).toBe("remote");
  },
);
