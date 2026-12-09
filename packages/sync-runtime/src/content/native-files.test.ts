import { testScan } from "../test-support/operations";
import { createTestSyncStore } from "../test-support/memory/in-memory-sync-store";
import { queueMutation, TEST_VAULT_KEY } from "../test-support/fixtures/sync";
import { createPushService, createPushSession, pushAcrossReconnects } from "../runtime/__tests__/helpers";
import { wasmRuntime } from "../wasm";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSyncCryptoContext, decryptSyncBlob, encryptedSyncBlobSize } from "../crypto/crypto";
import { createBytesInFlightBudget, SyncContentRuntime } from "./content-runtime";
import { hashNativeFile } from "./native-files";

const chunkBytes = wasmRuntime().fileChunkBytes();

async function fixture(size = chunkBytes + 17) {
  const directory = await fs.mkdtemp(join(tmpdir(), "synch-chunks-"));
  onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
  const path = "attachment.bin";
  const host = { fs, crypto, resolve: (name: string) => join(directory, name) };
  const bytes = crypto.randomBytes(size);
  await fs.writeFile(host.resolve(path), bytes);
  return { host, path, bytes, size, hash: crypto.createHash("sha256").update(bytes).digest("hex") };
}

it("hashes a large file with one reusable input buffer and never requests a whole read", async () => {
  const { host, path, size, hash } = await fixture();
  const buffers = new Set<ArrayBufferLike>();
  const lengths: number[] = [];
  expect(await hashNativeFile(host, path, size, chunk => {
    buffers.add(chunk.buffer);
    lengths.push(chunk.length);
  })).toBe(hash);
  expect(lengths).toEqual([chunkBytes, 17]);
  expect(buffers.size).toBe(1);
  const budget = createBytesInFlightBudget(chunkBytes);
  const load = vi.fn(async () => ({
    ...host,
    resolve(name: string) {
      expect(budget.bytesInFlight).toBe(chunkBytes);
      return host.resolve(name);
    },
  }));
  const runtime = new SyncContentRuntime({ nativeFiles: load, byteBudget: budget });
  onTestFinished(() => runtime.dispose());
  await runtime.hashFile(path, chunkBytes, async () => new Uint8Array(chunkBytes));
  expect(load).not.toHaveBeenCalled();
  const whole = vi.fn(async () => new Uint8Array());
  expect(await runtime.hashFile(path, size, whole)).toBe(hash);
  expect(load).toHaveBeenCalledOnce();
  expect(budget.bytesInFlight).toBe(0);
  expect(whole).not.toHaveBeenCalled();
});

it("rejects a native scan if a live file grows after listing", async () => {
  const { host, path, size } = await fixture();
  const store = createTestSyncStore();
  onTestFinished(() => store.close());
  const file = { path, size, mtime: 1, readBytes: vi.fn(async () => new Uint8Array()) };
  const budget = createBytesInFlightBudget(chunkBytes);
  const runtime = new SyncContentRuntime({
    byteBudget: budget,
    nativeFiles: async () => {
      await fs.appendFile(host.resolve(path), "!");
      file.size++;
      return host;
    },
  });
  onTestFinished(() => runtime.dispose());
  const scan = testScan({
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    shouldSyncPath: () => true,
    scanner: { listFiles: async () => [file] },
    contentRuntime: runtime,
  });
  await expect(scan.reconcileOnce()).rejects.toThrow("changed");
  expect(file.readBytes).not.toHaveBeenCalled();
  expect(await store.listDirtyEntries()).toEqual([]);
  expect(budget.bytesInFlight).toBe(0);
});

it("uses one native reader per upload attempt and verifies the staged file on reconnect", async () => {
  const { host, path, size, hash } = await fixture();
  const store = createTestSyncStore();
  onTestFinished(() => store.close());
  await queueMutation(store, { mutationId: "edit", entryId: "entry", blobId: "blob", path, hash });
  const resolve = vi.fn(host.resolve);
  const load = vi.fn(async () => ({ ...host, resolve }));
  const budget = createBytesInFlightBudget();
  const runtime = new SyncContentRuntime({ nativeFiles: load, byteBudget: budget });
  onTestFinished(() => runtime.dispose());
  const readBytes = vi.fn(async () => { throw new Error("Unexpected whole-file read"); });
  const uploadBlob = vi.fn(async (_vault: string, blobId: string, encrypted: Uint8Array) => {
    expect(budget.bytesInFlight).toBe(2 * (encryptedSyncBlobSize(size) + chunkBytes));
    const bytes = await decryptSyncBlob(TEST_VAULT_KEY, encrypted, { blobId });
    expect(crypto.createHash("sha256").update(bytes).digest("hex")).toBe(hash);
  });
  const service = createPushService(store, {
    contentRuntime: runtime,
    fileReader: { getFileSize: async () => size, readBytes },
    blobClient: { uploadBlob },
  });
  let first = true;
  const session = createPushSession(async mutation => {
    if (first) {
      first = false;
      throw new Error("connection lost");
    }
    return { cursor: 1, entryId: mutation.entryId, revision: 1 };
  });
  session.maxFileSizeBytes = encryptedSyncBlobSize(size);
  const attempt = pushAcrossReconnects(service, session);
  await expect(attempt()).rejects.toThrow("connection lost");
  expect(load).toHaveBeenCalledOnce();
  await attempt();
  expect(load).toHaveBeenCalledTimes(2);
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(uploadBlob).toHaveBeenCalledOnce();
  expect(readBytes).not.toHaveBeenCalled();
  expect(budget.bytesInFlight).toBe(0);
  expect(await store.listDirtyEntries()).toEqual([]);
});

it("produces authenticated v2 bytes readable by existing WebCrypto clients", async () => {
  const { host, path, size, hash } = await fixture();
  const key = crypto.randomBytes(32);
  const context = createSyncCryptoContext(key);
  onTestFinished(() => context.dispose());
  const blob = { blobId: "large" };
  const sealed = await context.encryptFile(host, path, size, blob);
  expect(sealed.hash).toBe(hash);
  expect(sealed.encryptedBytes.length).toBe(encryptedSyncBlobSize(size));
  const bytes = await decryptSyncBlob(key, sealed.encryptedBytes, blob);
  expect(crypto.createHash("sha256").update(bytes).digest("hex")).toBe(hash);
  await expect(decryptSyncBlob(key, sealed.encryptedBytes, { blobId: "other" })).rejects.toThrow();
  sealed.encryptedBytes[chunkBytes] ^= 1;
  await expect(decryptSyncBlob(key, sealed.encryptedBytes, blob)).rejects.toThrow();
});

it("rejects a replaced file and closes the original handle on failure", async () => {
  const { host, path, size } = await fixture();
  const filename = host.resolve(path);
  const handle = await fs.open(filename, "r");
  const close = vi.spyOn(handle, "close");
  const replacement = filename + ".replacement";
  await fs.writeFile(replacement, new Uint8Array(size));
  const changing = { ...host, fs: {
    open: async () => handle,
    stat: async () => {
      await fs.rename(replacement, filename);
      return fs.stat(filename);
    },
  } };
  await expect(hashNativeFile(changing, path, size)).rejects.toThrow("changed");
  expect(close).toHaveBeenCalledOnce();
});

it("handles short reads without skipping bytes or hashing the unused tail", async () => {
  const { host, path, size, hash } = await fixture(127);
  const handle = await fs.open(host.resolve(path), "r");
  const limited = {
    ...host, fs: { stat: fs.stat, open: async () => ({
      stat: () => handle.stat(), close: () => handle.close(),
      read: (buffer: Uint8Array, offset: number, length: number, position: number) =>
        handle.read(buffer, offset, Math.min(11, length), position),
    }) },
  };
  expect(await hashNativeFile(limited, path, size)).toBe(hash);
});

it("uses the portable reader for small files and for hosts without native access", async () => {
  const { host, path } = await fixture(7);
  const read = vi.fn(() => fs.readFile(host.resolve(path)));
  const small = new SyncContentRuntime({ nativeFiles: host });
  const portable = new SyncContentRuntime();
  onTestFinished(async () => { await small.dispose(); await portable.dispose(); });
  const expected = await small.hashFile(path, 7, read);
  expect(await portable.hashFile(path, chunkBytes + 1, read)).toBe(expected);
  expect(read).toHaveBeenCalledTimes(2);
});
