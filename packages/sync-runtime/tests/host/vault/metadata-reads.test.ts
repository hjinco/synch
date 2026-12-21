import { expect, it, vi } from "bun:test";
import { LocalFilesChangedError } from "../../../src/errors";
import { listing, openEvent } from "../../../src/host/local";
import { fileReads } from "../../../src/host/files";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";

const path = "note.md";
const stat = { size: 3, mtime: 1, ctime: 2 };

function fixture() {
  return {
    blockReader: "snapshot" as const,
    readBytes: vi.fn(async () => new TextEncoder().encode("abc")),
    statFile: vi.fn(async () => stat),
  };
}

it("uses a stable vault snapshot for metadata when the adapter has no block reader", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  const { hash, bytes } = await files.readAndHash(path, 3);
  expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(bytes).toHaveLength(3);
  expect(vault.statFile).toHaveBeenCalledTimes(2);
});

it("checks size before reading and leaves ordinary v2 reads unchanged", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  await expect(files.readAndHash(path, 2)).rejects.toThrow(/limit/);
  expect(vault.readBytes).not.toHaveBeenCalled();
  await expect(files.readAndHash(path)).resolves.toHaveProperty("hash");
});

it("refuses an unverifiable snapshot without reading the file", async () => {
  const { readBytes } = fixture();
  const files = fileReads({ readBytes }, createTestContentRuntime());
  await expect(files.readAndHash(path, 3)).rejects.toThrow(/snapshot/);
  expect(readBytes).not.toHaveBeenCalled();
  await expect(files.readAndHash(path)).resolves.toHaveProperty("hash");
});

it("rejects saves during the read or while the worker hashes the file", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  vault.readBytes.mockResolvedValueOnce(new Uint8Array(4));
  await expect(files.readAndHash(path, 3)).rejects.toBeInstanceOf(LocalFilesChangedError);
  vault.statFile.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, mtime: 4 });
  await expect(files.readAndHash(path, 3)).rejects.toBeInstanceOf(LocalFilesChangedError);
});

it("uses the declared bounded reader and rejects an oversized response", async () => {
  const vault = { ...fixture(), blockReader: "bounded" as const, readBlock: vi.fn(async () => new Uint8Array(3)) };
  const files = fileReads(vault, createTestContentRuntime());
  await expect(files.readAndHash(path, 3)).resolves.toHaveProperty("hash");
  expect(vault.readBlock).toHaveBeenCalledWith(path, 3);
  await expect(files.readAndHash(path, 2)).rejects.toThrow(/limit/);
  expect(vault.readBytes).not.toHaveBeenCalled();
});

it("lets the planner consume the original snapshot even above one block", async () => {
  const source = new Uint8Array(8 * 1024 * 1024 + 1);
  const vault = fixture();
  vault.readBytes.mockResolvedValue(source);
  vault.statFile.mockResolvedValue({ ...stat, size: source.length });
  const runtime = createTestContentRuntime();
  const hash = vi.spyOn(runtime, "hashAndReturnBytes");
  const files = fileReads(vault, runtime);
  await expect(files.readSnapshot(path, source.length)).resolves.toBe(source);
  expect(hash).not.toHaveBeenCalled();
  expect(vault.readBytes).toHaveBeenCalledTimes(1);
  expect(vault.statFile).toHaveBeenCalledTimes(2);
  expect(vault).not.toHaveProperty("readBlock");
});

it.each([-1, 2, 2.5, NaN, Infinity])("rejects the snapshot limit %s before reading", async limit => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  await expect(files.readSnapshot(path, limit)).rejects.toThrow(/limit/);
  expect(vault.readBytes).not.toHaveBeenCalled();
});

it("checks growth, replacement, missing stats and empty snapshots", async () => {
  const vault = fixture();
  const runtime = createTestContentRuntime();
  const files = fileReads(vault, runtime);
  vault.statFile.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, ctime: 3 });
  await expect(files.readSnapshot(path, 3)).rejects.toBeInstanceOf(LocalFilesChangedError);
  vault.readBytes.mockResolvedValueOnce(new Uint8Array(4));
  await expect(files.readSnapshot(path, 3)).rejects.toBeInstanceOf(LocalFilesChangedError);
  vault.statFile.mockResolvedValue({ ...stat, size: 0 });
  vault.readBytes.mockResolvedValue(new Uint8Array());
  await expect(files.readSnapshot(path, 0)).resolves.toHaveLength(0);
  const missing = fileReads({ readBytes: vault.readBytes }, runtime);
  await expect(missing.readSnapshot(path, 0)).rejects.toThrow(/snapshot/);
  expect(vault.readBytes).toHaveBeenCalledTimes(3);
});

it("never switches to whole-file reads on a block reader error", async () => {
  const vault = { ...fixture(), blockReader: "bounded" as const, readBlock: vi.fn(async () => new Uint8Array(3)) };
  const files = fileReads(vault, createTestContentRuntime());
  vault.readBlock.mockRejectedValueOnce(new Error("Read interrupted"));
  await expect(files.readSnapshot(path, 3)).rejects.toThrow("Read interrupted");
  await expect(files.readSnapshot(path, 2)).rejects.toThrow(/limit/);
  expect(vault.readBytes).not.toHaveBeenCalled();
});

it("keeps snapshot deferral distinct from a changed or failed read", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  const error = await files.readSnapshot(path, 2).catch(error => error);
  expect(files.deferredSnapshot(error)).toBe(true);
  expect(files.deferredSnapshot(new Error("File exceeds snapshot limit"))).toBe(false);
  expect(files.deferredSnapshot(new LocalFilesChangedError([path]))).toBe(false);
});

it("applies the upload limit to listed files and defers events without a current size", async () => {
  const vault = fixture();
  const contentRuntime = createTestContentRuntime();
  const scanner = { ...vault, listFiles: async () => [{ ...stat, path, readBytes: vault.readBytes }] };
  const scan = await listing({ scanner, contentRuntime }).list();
  const times = new Float64Array([-1, -1]);
  await expect(scan.hashListed(0, 2, times)).rejects.toThrow(/limit/);
  expect([...times]).toEqual([-1, -1]);
  const event = openEvent({ contentRuntime, vaultAdapter: vault }, { readBytes: vault.readBytes, stat });
  await expect(event.hashCurrent(3, true)).resolves.toBeNull();
  const growing = openEvent({ contentRuntime, vaultAdapter: vault }, { readBytes: vault.readBytes, stat, currentStat: vault.statFile });
  await expect(growing.hashCurrent(2, true)).resolves.toEqual({ required: 3 });
  expect(vault.readBytes).not.toHaveBeenCalled();
  vault.statFile.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, ctime: 7 });
  await expect(scan.hashListed(0, 3, times)).rejects.toBeInstanceOf(LocalFilesChangedError);
  expect([...times]).toEqual([-1, -1]);
  await expect(scan.hashListed(0, 3, times)).resolves.toMatch(/^[a-f0-9]{64}$/);
  expect(times[0]).toBeGreaterThanOrEqual(0);
  expect(times[1]).toBeGreaterThanOrEqual(0);
  await expect(event.hashCurrent(3)).resolves.toHaveProperty("hash");
});

it("admits a bounded scanner without statFile and skips unverifiable v3 reads", async () => {
  const { readBytes } = fixture();
  const contentRuntime = createTestContentRuntime();
  const listFiles = async () => [{ ...stat, path, readBytes }];
  const unbounded = await listing({ scanner: { listFiles }, contentRuntime }).list();
  expect(unbounded.canSnapshot).toBe(false);
  const readBlock = vi.fn(async () => new Uint8Array(3));
  const scan = await listing({ scanner: { listFiles, blockReader: "bounded", readBlock }, contentRuntime }).list();
  expect(scan.canSnapshot).toBe(true);
  await expect(scan.hashListed(0, 3)).resolves.toMatch(/^[a-f0-9]{64}$/);
  expect(readBlock).toHaveBeenCalledWith(path, 3);
  readBlock.mockResolvedValueOnce(new Uint8Array(2));
  await expect(scan.hashListed(0, 3)).rejects.toBeInstanceOf(LocalFilesChangedError);
  expect(readBytes).not.toHaveBeenCalled();
  await expect(unbounded.hashListed(0)).resolves.toMatch(/^[a-f0-9]{64}$/);
});

it("defers bounded views that would pin an oversized backing buffer", async () => {
  const vault = fixture();
  const large = new Uint8Array(16);
  const view = large.subarray(1, 4);
  vault.readBytes.mockResolvedValue(view);
  const runtime = createTestContentRuntime();
  const hash = vi.spyOn(runtime, "hashAndReturnBytes");
  const files = fileReads(vault, runtime);
  await expect(files.readSnapshot(path, 3)).rejects.toThrow(/limit/);
  await expect(files.readAndHash(path, 3)).rejects.toThrow(/limit/);
  const event = openEvent({ contentRuntime: runtime, vaultAdapter: vault }, { stat, currentStat: vault.statFile, readBytes: vault.readBytes });
  await expect(event.hashCurrent(3, true)).resolves.toBeNull();
  expect(hash).not.toHaveBeenCalled();
  await expect(files.readAndHash(path)).resolves.toHaveProperty("hash");
  expect(hash).toHaveBeenCalledOnce();
});

it("requires a declared and available reader before using either limited path", async () => {
  const { statFile, readBytes } = fixture();
  const readBlock = vi.fn(async () => new Uint8Array(3));
  const runtime = createTestContentRuntime();
  for (const vault of [
    { statFile, readBytes, readBlock },
    { blockReader: "bounded" as const, statFile, readBytes },
    { blockReader: "snapshot" as const, readBytes, readBlock },
  ]) {
    const files = fileReads(vault, runtime);
    const scan = await listing({ scanner: { ...vault, listFiles: async () => [] }, contentRuntime: runtime }).list();
    expect(scan.canSnapshot).toBe(false);
    const event = openEvent({ contentRuntime: runtime, vaultAdapter: vault }, { readBytes, stat, currentStat: statFile });
    await expect(event.hashCurrent(3, true)).resolves.toBeNull();
    await expect(files.readSnapshot(path, 3)).rejects.toThrow(/unavailable/);
    await expect(files.readAndHash(path, 3)).rejects.toThrow(/unavailable/);
  }
  expect(readBlock).not.toHaveBeenCalled();
  expect(readBytes).not.toHaveBeenCalled();
});

it("rechecks the v2 upload stat before a snapshot and discards replacement bytes", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  for (const bounded of [false, true]) {
    vault.readBytes.mockClear();
    await expect(files.readUpload(path, 2, 1, bounded)).rejects.toBeInstanceOf(LocalFilesChangedError);
    await expect(files.readUpload(path, 3, 0, bounded)).rejects.toBeInstanceOf(LocalFilesChangedError);
    await expect(files.readUpload(path, undefined, undefined, bounded)).rejects.toThrow(/snapshot/);
    expect(vault.readBytes).not.toHaveBeenCalled();
    vault.statFile.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, ctime: 7 });
    await expect(files.readUpload(path, 3, 1, bounded)).rejects.toBeInstanceOf(LocalFilesChangedError);
    expect(vault.readBytes).toHaveBeenCalledOnce();
  }
});

it("refuses unbudgeted fallback for scheduled v2 and keeps compatibility reads for other hosts", async () => {
  const { readBytes } = fixture();
  const files = fileReads({ readBytes }, createTestContentRuntime());
  await expect(files.readUpload(path, 3, 1, true)).rejects.toThrow(/snapshot/);
  expect(readBytes).not.toHaveBeenCalled();
  await expect(files.readUpload(path, undefined, undefined, false)).resolves.toHaveLength(3);
  expect(readBytes).toHaveBeenCalledOnce();
});

it("uses a bounded v2 reader with a known size even without a stat method", async () => {
  const { readBytes } = fixture();
  const readBlock = vi.fn(async () => new Uint8Array(3));
  const files = fileReads({ readBytes, blockReader: "bounded", readBlock }, createTestContentRuntime());
  await expect(files.readUpload(path, 3, undefined, true)).resolves.toHaveLength(3);
  expect(readBlock).toHaveBeenCalledWith(path, 3);
  readBlock.mockResolvedValueOnce(new Uint8Array(2));
  const short = await files.readUpload(path, 3, undefined, true).catch(error => error);
  expect(files.deferredSnapshot(short)).toBe(true);
  expect(readBytes).not.toHaveBeenCalled();
});

it("skips a truncated upload before reading but lets a live check see the smaller file", async () => {
  const vault = fixture();
  const files = fileReads(vault, createTestContentRuntime());
  const error = await files.readSnapshot(path, 4).catch(error => error);
  expect(files.deferredSnapshot(error)).toBe(true);
  expect(vault.readBytes).not.toHaveBeenCalled();
  await expect(files.readSnapshot(path, 4, false)).resolves.toHaveLength(3);
  await expect(files.readAndHash(path, 4)).resolves.toHaveProperty("hash");
  expect(vault.readBytes).toHaveBeenCalledTimes(2);
});
