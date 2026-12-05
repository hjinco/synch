import { FileSystemAdapter, Platform, type Plugin } from "obsidian";
import type { NativeFileAccess } from "@synch/sync-client/runtime";

export function desktopFiles(plugin: Plugin): (() => Promise<NativeFileAccess>) | undefined {
  if (Platform.isDesktop && Platform.isDesktopApp) {
    const adapter = plugin.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return undefined;

    // Keep startup synchronous and share imports across concurrent large file reads.
    const load = async (): Promise<NativeFileAccess> => {
      const [fs, crypto, paths] = await Promise.all([
        import("fs/promises"),
        import("crypto"),
        import("path"),
      ]);
      return { fs, crypto, resolve: vaultPathResolver(adapter, paths) };
    };
    let pending: Promise<NativeFileAccess> | undefined;
    return () => (pending ??= load());
  }
  return undefined;
}

function vaultPathResolver(adapter: FileSystemAdapter, paths: typeof import("node:path")) {
  const root = adapter.getBasePath();
  return (path: string) => {
    const filename = adapter.getFullPath(path);
    const relative = paths.relative(root, filename);
    if (!relative || paths.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${paths.sep}`)) {
      throw new Error("Invalid vault file path.");
    }
    return filename;
  };
}
