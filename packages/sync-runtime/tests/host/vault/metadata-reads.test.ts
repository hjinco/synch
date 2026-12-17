import { expect, it, vi } from "vitest";
import { LocalFilesChangedError } from "../../../src/errors";
import { fileReads } from "../../../src/host/files";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";

const path = "note.md";
const stat = { size: 3, mtime: 1, ctime: 2 };

function fixture() {
  return {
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

it("uses the block reader when available and rejects an oversized response", async () => {
  const vault = { ...fixture(), readBlock: vi.fn(async () => new Uint8Array(3)) };
  const files = fileReads(vault, createTestContentRuntime());
  await expect(files.readAndHash(path, 3)).resolves.toHaveProperty("hash");
  expect(vault.readBlock).toHaveBeenCalledWith(path, 3);
  await expect(files.readAndHash(path, 2)).rejects.toThrow(/limit/);
  expect(vault.readBytes).not.toHaveBeenCalled();
});
