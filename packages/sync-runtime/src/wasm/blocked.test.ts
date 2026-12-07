import { expect, it, vi } from "vitest";
import { wasmRuntime } from "./runtime";

// Records any use of the key. These cases must not decrypt metadata.
function cipher() {
  const host = { deriveAesKey: vi.fn(), seal: vi.fn(), open: vi.fn(), random: vi.fn() };
  return { host, cipher: new (wasmRuntime().SyncCipher)(host, new Uint8Array(32)) };
}

function remote(path: string, index: number) {
  return {
    entryId: String(index), path, deleted: false, revision: 1,
    blobId: null, hash: null, updatedAt: 1,
  };
}

it("keeps warning order and deduplicates remote paths across Wasm batches", async () => {
  const rows = Array.from({ length: 256 }, (_, i) => remote(i ? i + ".md" : "한글:1.md", i));
  rows.push(remote("한글:1.md", 256), remote("CON.txt", 257), { ...remote("gone:2.md", 258), deleted: true });
  const store = { listBlockedDirtyEntriesByReason: async () => [], listRemoteStates: async () => rows };
  const { host, cipher: key } = cipher();
  const { Operations } = wasmRuntime();
  const files = await new Operations().listBlockedFiles(store, key);
  expect(files.map(file => file.path)).toEqual(["한글:1.md", "CON.txt"]);
  expect(host.deriveAesKey).not.toHaveBeenCalled();
  expect(host.open).not.toHaveBeenCalled();
});

it("rejects an unpaired surrogate before it can turn into another vault path", async () => {
  const store = {
    listBlockedDirtyEntriesByReason: async () => [],
    listRemoteStates: async () => [remote("bad:" + String.fromCharCode(0xd800) + ".md", 1)],
  };
  const { Operations } = wasmRuntime();
  await expect(new Operations().listBlockedFiles(store, cipher().cipher))
    .rejects.toThrow("Invalid push entry data");
});
