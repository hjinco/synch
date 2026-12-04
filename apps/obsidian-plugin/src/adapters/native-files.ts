import { FileSystemAdapter, Platform, type Plugin } from "obsidian";
import type { SyncEngineDeps } from "@synch/sync-client/engine";

/** Keep Node imports behind the desktop check. Mobile uses Obsidian's binary APIs. */
export function desktopFiles(plugin: Plugin): SyncEngineDeps["nativeFiles"] {
  if (!Platform.isDesktopApp) return undefined;
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) return undefined;
  const fs = require("fs/promises") as typeof import("node:fs/promises");
  const crypto = require("crypto") as typeof import("node:crypto");
  const paths = require("path") as typeof import("node:path");
  const root = adapter.getBasePath();
  return {
    fs, crypto,
    resolve(path) {
      const filename = adapter.getFullPath(path);
      const relative = paths.relative(root, filename);
      if (!relative || paths.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${paths.sep}`)) {
        throw new Error("Invalid vault file path.");
      }
      return filename;
    },
  };
}
