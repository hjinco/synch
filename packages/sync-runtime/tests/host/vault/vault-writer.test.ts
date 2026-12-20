import { expect, it, vi } from "bun:test";
import { createVaultAdapter } from "../../support/memory/recording-vault";
import { writeVaultBytes } from "../../wasm/bindings.js";

it("preserves a UTF-8 BOM and writes malformed Markdown as binary across Wasm", async () => {
  const vault = createVaultAdapter();
  const text = vi.spyOn(vault, "writeText");
  const binary = vi.spyOn(vault, "writeBinary");
  const note = "\uFEFFnote\r\n";
  await writeVaultBytes(vault, "bom.md", new TextEncoder().encode(note));
  expect(text).toHaveBeenCalledExactlyOnceWith("bom.md", note);

  const malformed = Uint8Array.of(0xff, 0xfe, 0x61, 0);
  await writeVaultBytes(vault, "legacy.md", malformed);
  expect(binary).toHaveBeenCalledExactlyOnceWith("legacy.md", malformed);
});

it("binds host protection to the writer and rejects malformed paths before writing", async () => {
  const vault = {
    ...createVaultAdapter(),
    protectedPath: ".obsidian/workspace.json",
    isProtectedVaultPath(path: string) {
      return path === this.protectedPath;
    },
  };
  const bytes = new Uint8Array();
  await expect(writeVaultBytes(vault, vault.protectedPath, bytes)).rejects.toThrow(/reserved/);
  await expect(writeVaultBytes(vault, "bad\ud800.md", bytes)).rejects.toThrow();
  expect(vault.writes).toEqual([]);
});
