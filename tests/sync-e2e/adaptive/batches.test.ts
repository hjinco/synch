import { signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { snapshotSetup } from "../harness/snapshot";
import { cli } from "./cli";

let server: TestServer;
let session: Awaited<ReturnType<typeof signUpSession>>;
beforeAll(async () => {
  server = await startServer("self-host");
  session = await signUpSession(server.baseUrl);
});
afterAll(async () => { await server?.close(); });

const encode = (value: string) => new TextEncoder().encode(value);
// Four wire header bytes, 12-byte nonce and 16-byte tag per v3 ciphertext.
const overhead = 32;
const cipherLimit = 128 * 1024;

function fixture(count: number) {
  const boundary = cipherLimit - overhead;
  return Array.from({ length: count }, (_, i) => {
    const size = i === 0 ? 0 : i < 4 ? 4096 : [boundary - 1, boundary, boundary + 1, 4096][i % 4];
    return [`파일-${i}.${i > 12 && i % 3 === 0 ? "png" : "md"}`, String.fromCharCode(65 + i % 26).repeat(size)] as const;
  });
}

describe.each(["desktop", "mobile"])("v3 block batches on %s", platform => {
  const mobile = platform === "mobile";
  const setup = snapshotSetup(platform, () => ({ baseUrl: server.baseUrl, cookie: session.cookie }));

  for (const count of [1, 2, 48]) {
    it.each(["CLI", "Obsidian"])(`transfers ${count} ${count === 1 ? "file" : "files"} from %s`, async sender => {
      if (!session.bearer) throw new Error("Missing CLI session");
      const peer = await setup();
      const native = await cli(server.baseUrl, session.bearer, peer.remote.id);
      const files = fixture(count);
      const network = peer.device.network;
      if (sender === "CLI") {
        for (const [name, text] of files) await native.write(name, text);
        const stats = await native.sync();
        expect(stats).toMatchObject({ cursor: count, pending: false });
        if (count === 1) expect(stats).toMatchObject({ putBatches: 0, uploads: 1, commits: 1 });
        if (count > 2) {
          expect(stats.putBatches).toBeGreaterThan(0);
          expect(stats.uploads).toBeLessThan(count);
          expect(stats.commits).toBeLessThan(count);
        }
        await peer.runtime.pullOnlyOnce();
        for (const [name, text] of files) expect(await peer.vault.adapter.readBytes(name)).toEqual(encode(text));
        if (count > 2) expect(network.downloadBatches.length).toBeGreaterThan(0);
      } else {
        for (const [name, text] of files) await peer.vault.save(name, encode(text));
        expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
        const stats = await native.sync();
        expect(stats).toMatchObject({ cursor: count, pending: false, uploads: 0, commits: 0 });
        if (count === 1) expect(stats.getBatches).toBe(0);
        if (count > 2) {
          expect(network.uploadBatches.length).toBeGreaterThan(0);
          expect(stats.getBatches).toBeGreaterThan(0);
        }
        for (const [name, text] of files) expect(await native.text(name)).toBe(text);
      }
      if (count === 1) {
        expect(network.uploadBatches).toEqual([]);
        expect(network.downloadBatches).toEqual([]);
      }
      const bodies = sender === "CLI" ? network.downloads : network.uploads;
      const bySize = (a: number, b: number) => a - b;
      expect(bodies.map(body => body.length).sort(bySize)).toEqual(files.map(([, text]) => text.length + overhead).sort(bySize));
      expect(await peer.store.getCursor()).toBe(count);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      const [rows] = await peer.store.readEntries(["all"]);
      expect(rows).toHaveLength(count);
      for (const [name, text] of files) {
        expect(rows.find(row => row.localPath === name)).toMatchObject({
          basePath: name, baseRevision: 1, baseV3: { length: text.length }, localV3: { length: text.length }, dirty: false,
        });
      }
      expect(peer.device.errors).toEqual([]);
    });
  }

  it.each([cipherLimit - 1, cipherLimit, cipherLimit + 1])("classifies %i-byte ciphertexts in both directions", async size => {
    const sender = await setup();
    const names = Array.from({ length: 16 }, (_, i) => `limit-${i}.md`);
    const bytes = (i: number) => new Uint8Array(size - overhead).fill(65 + i);
    for (const [i, name] of names.entries()) await sender.vault.save(name, bytes(i));
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
    expect(sender.device.network.uploadBatches.length > 0).toBe(size <= cipherLimit);
    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    expect(peer.device.network.downloadBatches.length > 0).toBe(size <= cipherLimit);
    expect(await peer.store.getCursor()).toBe(names.length);
    for (const [i, name] of names.entries()) expect(await peer.vault.adapter.readBytes(name)).toEqual(bytes(i));
  });

  it.each(["reading the response", "publishing a file"])("restarts after disconnecting while %s", async phase => {
    const sender = await setup();
    // Distinct lengths identify ciphertexts without exposing file names to the transport.
    const notes = Array.from({ length: 24 }, (_, i) => [`resume-${i}.md`, encode("x".repeat(8192 + i))] as const);
    for (const [name, bytes] of notes) await sender.vault.save(name, bytes);
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

    const peer = await setup(undefined, { remote: sender.remote });
    const { network } = peer.device;
    const adapter = peer.vault.adapter;
    const create = adapter.writeBytesIfAbsent.bind(adapter);
    let interrupted = false;
    let installedPath = "";
    if (phase === "reading the response") {
      const request = network.httpClient.request.bind(network.httpClient);
      let started = false;
      network.httpClient.request = async input => {
        if (started || !input.url.endsWith("/roots/batch")) return request(input);
        started = true;
        const response = await fetch(input.url, { method: input.method, headers: input.headers, body: input.body });
        const reader = response.body!.getReader();
        const { value } = await reader.read();
        await reader.cancel();
        interrupted = response.status === 200 && new TextDecoder().decode(value?.slice(0, 4)) === "SGB1";
        network.close();
        // Only a prefix of the SGB1 header arrives at the runtime.
        return { status: response.status, arrayBuffer: value!.slice(0, 4).buffer };
      };
    } else {
      adapter.writeBytesIfAbsent = async (...args) => {
        const installed = await create(...args);
        if (installed && !interrupted && network.batchedDownloadSizes.has(args[1].length + overhead)) {
          interrupted = true;
          installedPath = args[0];
          network.close();
          throw new Error("Connection lost after installation");
        }
        return installed;
      };
    }
    await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow();
    expect(interrupted).toBe(true);
    expect(await peer.store.getCursor()).toBeLessThan(notes.length);
    await peer.close();
    adapter.writeBytesIfAbsent = create;
    if (phase === "publishing a file") {
      expect(await adapter.readBytes(installedPath)).toEqual(notes.find(([name]) => name === installedPath)![1]);
    }
    await peer.vault.refreshIndex(notes.map(([name]) => name));
    const missing: number[] = [];
    for (const [name, bytes] of notes) {
      if (!await adapter.exists(name)) missing.push(bytes.length + overhead);
    }

    const resumed = await setup(undefined, peer);
    expect((await resumed.runtime.syncOnce(undefined)).complete, String(resumed.device.errors)).toBe(true);
    expect(resumed.device.network.downloads.map(body => body.length).sort((a, b) => a - b)).toEqual(missing);
    expect(resumed.device.network.uploads).toEqual([]);
    expect(resumed.device.network.commitSizes).toEqual([]);
    expect(await resumed.store.getCursor()).toBe(notes.length);
    expect(await resumed.store.listDirtyEntries()).toEqual([]);
    const [rows] = await resumed.store.readEntries(["all"]);
    expect(rows).toHaveLength(notes.length);
    expect(rows.every(row => row.baseRevision === 1)).toBe(true);
    for (const [name, bytes] of notes) expect(await adapter.readBytes(name)).toEqual(bytes);
  });

  it("syncs a first vault in bounded direct block batches", async () => {
    const sender = await setup();
    const notes = Array.from({ length: 36 }, (_, i) => [`initial-${i}.md`, encode(i ? "x".repeat(4096) + i : "")] as const);
    for (const [name, bytes] of notes) await sender.vault.save(name, bytes);
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    const { uploads, uploadBatches } = sender.device.network;
    const { downloads, downloadBatches } = peer.device.network;
    const { commitSizes } = sender.device.network;
    expect(Math.max(...commitSizes)).toBeGreaterThan(1);
    expect(Math.max(...commitSizes)).toBeLessThanOrEqual(100);
    expect(commitSizes.reduce((sum, count) => sum + count, 0)).toBe(notes.length);
    expect(uploadBatches.length).toBeGreaterThan(0);
    expect(downloadBatches.length).toBeGreaterThan(0);
    expect(uploads).toHaveLength(notes.length);
    expect(downloads).toEqual(expect.arrayContaining(uploads));
    for (const count of [...uploadBatches, ...downloadBatches]) {
      expect(count).toBeGreaterThanOrEqual(2);
      expect(count).toBeLessThanOrEqual(mobile ? 16 : 32);
    }
    expect(downloads).toHaveLength(notes.length);
    expect(await peer.store.getCursor()).toBe(notes.length);
    expect(await peer.store.listDirtyEntries()).toEqual([]);
    for (const [name, bytes] of notes) expect(await peer.vault.adapter.readBytes(name)).toEqual(bytes);
    expect(peer.device.errors).toEqual([]);
  });

  for (const [put, get] of [[true, false], [false, true], [false, false]] as const) {
    it(`negotiates batch directions independently (PUT ${put}, GET ${get})`, async () => {
      const sender = await setup();
      const network = sender.device.network;
      network.blockPutBatch = put;
      network.blockGetBatch = get;
      const notes = Array.from({ length: 24 }, (_, index) => `note-${index}.md`);
      for (const note of notes) await sender.vault.save(note, encode(note));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      expect(network.uploadBatches.length > 0).toBe(put);
      if (!put) expect(network.commitSizes).toEqual(notes.map(() => 1));
      expect(network.uploads).toHaveLength(notes.length);
      const peer = await setup(undefined, { remote: sender.remote });
      peer.device.network.blockPutBatch = put;
      peer.device.network.blockGetBatch = get;
      await peer.runtime.pullOnlyOnce();
      expect(peer.device.network.downloadBatches.length > 0).toBe(get);
      expect(peer.device.network.downloads).toHaveLength(notes.length);
      expect(await peer.store.getCursor()).toBe(notes.length);
      for (const note of notes) expect(await peer.vault.adapter.readBytes(note)).toEqual(encode(note));
    });
  }

  it("recovers a lost batch PUT response after restart without sending sealed bodies again", async () => {
    const sender = await setup();
    const notes = Array.from({ length: 32 }, (_, index) => `retry-${index}.md`);
    for (const note of notes) await sender.vault.save(note, encode(note));
    const network = sender.device.network;
    const request = network.httpClient.request.bind(network.httpClient);
    let lost = false;
    network.httpClient.request = async input => {
      const result = await request(input);
      if (!lost && input.url.endsWith("/transfers/batch") && result.status === 200) {
        lost = true;
        throw new Error("Interrupted batch PUT");
      }
      return result;
    };
    expect((await sender.runtime.syncOnce(undefined)).complete).toBe(false);
    expect(lost).toBe(true);
    expect((await sender.store.listDirtyEntries()).length).toBeGreaterThan(0);
    await sender.close();
    const resumed = await setup(undefined, sender);
    expect((await resumed.runtime.syncOnce(undefined)).complete, String(resumed.device.errors)).toBe(true);
    expect(network.uploads.length + resumed.device.network.uploads.length).toBe(notes.length);
    expect(await resumed.store.getCursor()).toBe(notes.length);
    expect(await resumed.store.listDirtyEntries()).toEqual([]);
    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.store.getCursor()).toBe(notes.length);
    for (const note of notes) expect(await peer.vault.adapter.readBytes(note)).toEqual(encode(note));
  });

  it("recovers a disconnected commit batch without publishing a second revision", async () => {
    const sender = await setup();
    const notes = Array.from({ length: 32 }, (_, index) => `commit-retry-${index}.md`);
    for (const note of notes) await sender.vault.save(note, encode(note));
    const network = sender.device.network;
    network.disconnectOnBatchCommit = true;
    const first = await sender.runtime.syncOnce(undefined);
    expect(network.lostCommitItems).toBeGreaterThan(1);
    expect(first.complete).toBe(false);
    expect((await sender.store.listDirtyEntries()).length).toBeGreaterThanOrEqual(network.lostCommitItems);
    await sender.close();

    const resumed = await setup(undefined, sender);
    expect((await resumed.runtime.syncOnce(undefined)).complete, String(resumed.device.errors)).toBe(true);
    expect(await resumed.store.getCursor()).toBe(notes.length);
    expect(await resumed.store.listDirtyEntries()).toEqual([]);
    const peer = await setup(undefined, { remote: sender.remote });
    await peer.runtime.pullOnlyOnce();
    expect(await peer.store.getCursor()).toBe(notes.length);
    for (const note of notes) expect(await peer.vault.adapter.readBytes(note)).toEqual(encode(note));
  });
});
