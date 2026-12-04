import { describe, expect, it } from "vitest";

import { removeVaultPathIfExists, writeVaultBinary, writeVaultBytes } from "./vault-writer";
import type { SyncVaultWriter } from "./ports";

describe("vault writer", () => {
  it("creates parent directories and writes markdown as text", async () => {
    const writer = new MemoryVaultWriter();

    await writeVaultBytes(writer, "Folder/Nested/note.md", new TextEncoder().encode("hello"));

    expect(writer.directories).toEqual(new Set(["Folder", "Folder/Nested"]));
    expect(writer.textFiles.get("Folder/Nested/note.md")).toBe("hello");
    expect(writer.binaryFiles.has("Folder/Nested/note.md")).toBe(false);
  });

  it("preserves a UTF-8 BOM and falls back to binary for non-UTF-8 Markdown", async () => {
    const writer = new MemoryVaultWriter();
    const withBom = new TextEncoder().encode("\uFEFFnote\r\n");
    await writeVaultBytes(writer, "bom.md", withBom);
    expect(new TextEncoder().encode(writer.textFiles.get("bom.md"))).toEqual(withBom);

    const malformed = Uint8Array.of(0xff, 0xfe, 0x61, 0);
    await writeVaultBytes(writer, "legacy.md", malformed);
    expect(writer.binaryFiles.get("legacy.md")).toEqual(malformed);
  });

  it("writes non-markdown bytes as binary", async () => {
    const writer = new MemoryVaultWriter();
    const bytes = new Uint8Array([1, 2, 3]);

    await writeVaultBytes(writer, "Assets/image.png", bytes);

    expect(writer.directories).toEqual(new Set(["Assets"]));
    expect(writer.binaryFiles.get("Assets/image.png")).toEqual(bytes);
    expect(writer.textFiles.has("Assets/image.png")).toBe(false);
  });

  it("supports binary and remove-if-exists operations", async () => {
    const writer = new MemoryVaultWriter();

    await writeVaultBytes(writer, "Meta/manifest.json", new TextEncoder().encode("{}"));
    await writeVaultBinary(writer, "Backup/file.bin", new Uint8Array([9]));

    expect(await removeVaultPathIfExists(writer, "Meta/manifest.json")).toBe(true);
    expect(await removeVaultPathIfExists(writer, "missing.md")).toBe(false);
    expect(writer.binaryFiles.has("Meta/manifest.json")).toBe(false);
    expect(writer.binaryFiles.get("Backup/file.bin")).toEqual(new Uint8Array([9]));
  });

  it("refuses to modify reserved vault paths", async () => {
    const writer = new MemoryVaultWriter();

    await expect(writeVaultBytes(writer, ".git/config", new TextEncoder().encode("config"))).rejects.toThrow();
    expect(writer.directories.has(".git")).toBe(false);
  });

  it("uses writer-provided protected path rules", async () => {
    const writer = new MemoryVaultWriter(
      (path) => path === ".obsidian/workspace.json",
    );

    await writeVaultBytes(writer, ".obsidian/app.json", new TextEncoder().encode("{}"));
    await expect(writeVaultBytes(writer, ".obsidian/workspace.json", new TextEncoder().encode("{}"))).rejects.toThrow();

    expect(writer.binaryFiles.get(".obsidian/app.json")).toEqual(new TextEncoder().encode("{}"));
    expect(writer.binaryFiles.has(".obsidian/workspace.json")).toBe(false);
  });
});

class MemoryVaultWriter implements SyncVaultWriter {
  readonly directories = new Set<string>();
  readonly textFiles = new Map<string, string>();
  readonly binaryFiles = new Map<string, Uint8Array>();
  isProtectedVaultPath?: (path: string) => boolean;

  constructor(isProtected?: (path: string) => boolean) {
    if (isProtected) {
      this.isProtectedVaultPath = isProtected;
    }
  }

  async exists(path: string): Promise<boolean> {
    return (
      this.directories.has(path) ||
      this.textFiles.has(path) ||
      this.binaryFiles.has(path)
    );
  }

  async mkdir(path: string): Promise<void> {
    this.directories.add(path);
  }

  async writeText(path: string, content: string): Promise<void> {
    this.textFiles.set(path, content);
  }

  async writeBinary(path: string, content: Uint8Array): Promise<void> {
    this.binaryFiles.set(path, content);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const text = this.textFiles.get(oldPath);
    if (text !== undefined) {
      this.textFiles.delete(oldPath);
      this.textFiles.set(newPath, text);
      return;
    }

    const binary = this.binaryFiles.get(oldPath);
    if (binary !== undefined) {
      this.binaryFiles.delete(oldPath);
      this.binaryFiles.set(newPath, binary);
    }
  }

  async remove(path: string): Promise<void> {
    this.textFiles.delete(path);
    this.binaryFiles.delete(path);
  }
}
