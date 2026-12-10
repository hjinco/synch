export function createVaultAdapter(initialFiles: Record<string, string | Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([path, value]) => [
      path,
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    ]),
  );
  const directories = new Set<string>();
  const renames: Array<{ oldPath: string; newPath: string }> = [];
  const removes: string[] = [];
  const writes: string[] = [];

  return {
    files,
    renames,
    removes,
    writes,
    conflictPaths() {
      return [...files.keys()].filter((path) => path.includes(".sync-conflict-"));
    },
    text(path: string): string | null {
      const bytes = files.get(path);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    bytes(path: string): Uint8Array | null {
      return files.get(path) ?? null;
    },
    async exists(path: string): Promise<boolean> {
      return files.has(path) || directories.has(path);
    },
    async statKind(path: string): Promise<"file" | "folder" | null> {
      if (files.has(path)) return "file";
      return directories.has(path) ? "folder" : null;
    },
    async mkdir(path: string): Promise<void> {
      directories.add(path);
    },
    async readBytes(path: string): Promise<Uint8Array> {
      const bytes = files.get(path);
      if (!bytes) {
        throw new Error(`missing file fixture for ${path}`);
      }

      return bytes;
    },
    async getFileSize(path: string): Promise<number> {
      const bytes = files.get(path);
      if (!bytes) {
        throw new Error(`missing file fixture for ${path}`);
      }

      return bytes.byteLength;
    },
    async writeText(path: string, content: string): Promise<void> {
      writes.push(path);
      files.set(path, new TextEncoder().encode(content));
    },
    async writeBinary(path: string, content: Uint8Array): Promise<void> {
      writes.push(path);
      files.set(path, content);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const bytes = files.get(oldPath);
      if (!bytes) {
        throw new Error(`missing file fixture for ${oldPath}`);
      }

      renames.push({ oldPath, newPath });
      files.delete(oldPath);
      files.set(newPath, bytes);
    },
    async remove(path: string): Promise<void> {
      removes.push(path);
      files.delete(path);
      directories.delete(path);
    },
  };
}
