import { expect, it, vi } from "vitest";
import { createEmptyEntryRecord, type EntryRecord } from "../store/entry-record";
import type { SyncEntryTables } from "../store/ports";
import { isolatedHost } from "../test-support/operations";
import { wasmRuntime } from "../wasm";

// Records any use of the key. These cases must not decrypt metadata.
function cipher() {
  const host = { deriveAesKey: vi.fn(), seal: vi.fn(), open: vi.fn(), random: vi.fn() };
  return { host, cipher: new (wasmRuntime().SyncCipher)(host, new Uint8Array(32)) };
}

function remote(path: string, index: number): EntryRecord {
  return {
    ...createEmptyEntryRecord(String(index)),
    remoteKnown: true, remotePath: path, remoteRevision: 1, remoteDeleted: false, remoteUpdatedAt: 1,
  };
}

// Blocked lookups find nothing. Every other lookup returns the remote records as stored.
function tables(records: EntryRecord[]): SyncEntryTables {
  return {
    readEntries: async lookups => lookups.map(lookup => typeof lookup === "object" && "blocked" in lookup ? [] : records),
    transactEntries: async () => { throw new Error("unexpected write"); },
  };
}

it("keeps warning order and deduplicates remote paths", async () => {
  const rows = Array.from({ length: 256 }, (_, i) => remote(i ? i + ".md" : "한글:1.md", i));
  rows.push(remote("한글:1.md", 256), remote("CON.txt", 257), { ...remote("gone:2.md", 258), remoteDeleted: true });
  const { host, cipher: key } = cipher();
  const { SyncRuntime } = wasmRuntime();
  const files = await SyncRuntime.isolated(isolatedHost).listBlockedFiles(tables(rows), key);
  expect(files.map(file => file.path)).toEqual(["한글:1.md", "CON.txt"]);
  expect(host.deriveAesKey).not.toHaveBeenCalled();
  expect(host.open).not.toHaveBeenCalled();
});

it("rejects an unpaired surrogate before it can turn into another vault path", async () => {
  const store = tables([remote("bad:" + String.fromCharCode(0xd800) + ".md", 1)]);
  const { SyncRuntime } = wasmRuntime();
  await expect(SyncRuntime.isolated(isolatedHost).listBlockedFiles(store, cipher().cipher)).rejects.toThrow();
});
