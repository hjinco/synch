import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalDiskBlobObjectStorage } from "./local-disk-object-storage";

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body as ReadableStream<Uint8Array>;
}

describe("LocalDiskBlobObjectStorage", () => {
  let dir = "";
  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips and isolates vault prefixes", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    await expect(storage.putCiphertext("vault-1/blob-1", bytesOf("hello"))).resolves.toBe("stored");
    expect(await storage.exists("vault-1/blob-1")).toBe(true);
    expect(await storage.download("vault-1/missing")).toBeNull();
    await storage.deleteByPrefix("vault-1/");
    expect(await storage.exists("vault-1/blob-1")).toBe(false);
  });

  it("keeps generated keys separate from legacy files and purges both with the vault", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    await storage.putCiphertext("vault/v3", bytesOf("legacy"));
    const key = "vault/v3/pages/id/generation";
    await storage.putCiphertext(key, bytesOf("page"));
    expect(readFileSync(path.join(dir, "vault/.v3/pages/id.generation"), "utf8")).toBe("page");
    await storage.delete("vault/v3/pages/id/previous");
    expect(await new Response(await storage.download(key)).text()).toBe("page");
    expect(await new Response(await storage.download("vault/v3")).text()).toBe("legacy");
    await storage.deleteByPrefix("vault/");
    expect(await storage.exists(key)).toBe(false);
  });

  it("removes generated objects without leaving a directory per ID or deleting other generations", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    const oldKey = "vault/v3/blocks/id/previous";
    const newKey = "vault/v3/blocks/id/current";
    await storage.putCiphertext(oldKey, bytesOf("old"));
    await storage.putCiphertext(newKey, bytesOf("new"));
    await storage.delete(oldKey);
    expect(await new Response(await storage.download(newKey)).text()).toBe("new");
    expect(await storage.deleteMany([oldKey, newKey])).toEqual({ failedKeys: [] });
    expect(readdirSync(path.join(dir, "vault/.v3/blocks"))).toEqual([]);
  });

  it("deletes many keys without touching other vault prefixes", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    await storage.putCiphertext("vault-1/blob-1", bytesOf("one"));
    await storage.putCiphertext("vault-1/blob-2", bytesOf("two"));
    await storage.putCiphertext("vault-2/blob-1", bytesOf("keep"));

    await storage.deleteMany(["vault-1/blob-1", "vault-1/blob-2"]);

    expect(await storage.exists("vault-1/blob-1")).toBe(false);
    expect(await storage.exists("vault-1/blob-2")).toBe(false);
    expect(await storage.exists("vault-2/blob-1")).toBe(true);
  });

  it("reports failed keys without rolling back deletes that succeeded", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    await storage.putCiphertext("vault-1/blob-1", bytesOf("one"));
    await storage.putCiphertext("vault-1/blob-2", bytesOf("two"));

    await expect(
      storage.deleteMany(["vault-1/blob-1", "vault-1/../escape", "vault-1/blob-2"]),
    ).resolves.toEqual({
      failedKeys: ["vault-1/../escape"],
    });
    expect(await storage.exists("vault-1/blob-1")).toBe(false);
    expect(await storage.exists("vault-1/blob-2")).toBe(false);
  });

  it.each(["input_error", "short", "long"])(
    "cleans up a %s streamed upload and permits a subsequent retry",
    async (failure) => {
      dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
      const storage = new LocalDiskBlobObjectStorage(dir);
      const good = bytesOf("good");
      const checksum = createHash("sha256").update(good).digest();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const interrupted = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      const source = storage.openCiphertext(interrupted);
      try {
        const failedAttempt = source.prepare("vault/blob", good.length, checksum);
        const settled = Promise.allSettled([failedAttempt]);
        controller.enqueue(new TextEncoder().encode("x"));
        if (failure === "input_error") controller.error(new Error("connection reset"));
        else {
          if (failure === "long") controller.enqueue(new Uint8Array(4));
          controller.close();
        }
        const [result] = await settled;
        expect(result.status).toBe("rejected");
      } finally {
        await source.close();
      }
      expect(await storage.exists("vault/blob")).toBe(false);
      expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
      await storage.putCiphertext("vault/blob", good);
      expect(await new Response(await storage.download("vault/blob")).text()).toBe("good");
      expect(readdirSync(path.join(dir, "vault"))).toEqual(["blob"]);
    },
  );

  it.each(["stream", "buffer"])("never publishes a %s if syncing the part fails", async (mode) => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    const key = "vault/v3/blocks/id/current";
    const bytes = new TextEncoder().encode("new");
    await storage.putCiphertext(key, new TextEncoder().encode("old"));
    const probe = await open(dir, "r");
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("sync failed"));
    try {
      if (mode === "stream") {
        const source = storage.openCiphertext(streamOf("new"));
        try {
          const checksum = createHash("sha256").update(bytes).digest();
          await expect(source.prepare(key, bytes.length, checksum)).rejects.toThrow("sync failed");
        } finally {
          await source.close();
        }
      } else {
        await expect(storage.putCiphertext(key, bytes)).rejects.toThrow("sync failed");
      }
    } finally {
      sync.mockRestore();
    }
    expect(await new Response(await storage.download(key)).text()).toBe("old");
    expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
  });

  it("rejects traversal keys", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
    const storage = new LocalDiskBlobObjectStorage(dir);
    await expect(storage.putCiphertext("../escape", bytesOf("x"))).rejects.toThrow(
      /must not contain "\.\." segments/,
    );
  });

  it("cleans abandoned parts at startup without touching completed blobs", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-blob-startup-"));
    const first = new LocalDiskBlobObjectStorage(dir);
    await first.initialize();
    await first.putCiphertext("vault/blob", bytesOf("good"));
    writeFileSync(path.join(dir, ".uploads", "abandoned.part"), "partial");
    const next = new LocalDiskBlobObjectStorage(dir);
    await next.initialize();
    expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
    expect(await new Response(await next.download("vault/blob")).text()).toBe("good");
  });
  it("keeps temporary files inside a symlinked storage root and reserves their namespace", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "synch-blob-link-"));
    try {
      const target = path.join(root, "target");
      const link = path.join(root, "blobs");
      mkdirSync(target);
      symlinkSync(target, link, "dir");
      const storage = new LocalDiskBlobObjectStorage(link);
      await storage.initialize();
      writeFileSync(path.join(target, ".uploads", "pending.part"), "partial");
      await storage.putCiphertext("vault/blob", bytesOf("good"));
      for (const key of [".uploads/pending.part", "./.uploads/pending.part", ""]) {
        await expect(storage.download(key)).rejects.toThrow("reserved storage directory");
        await expect(storage.deleteByPrefix(key)).rejects.toThrow("reserved storage directory");
        await expect(storage.putCiphertext(key, bytesOf("x"))).rejects.toThrow(
          "reserved storage directory",
        );
      }
      await storage.deleteByPrefix("vault/");
      expect(readFileSync(path.join(target, ".uploads", "pending.part"), "utf8")).toBe("partial");
      expect(readdirSync(root).sort()).toEqual(["blobs", "target"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
