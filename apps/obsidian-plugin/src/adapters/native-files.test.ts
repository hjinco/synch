import { FileSystemAdapter, Platform } from "obsidian";
import { expect, it } from "vitest";
import { createTestPlugin } from "../test-support/test-plugin";
import { desktopFiles } from "./native-files";

it("keeps mobile on Obsidian reads", () => {
  const plugin = createTestPlugin();
  expect(desktopFiles(plugin)).toBeUndefined();
});

it("uses the desktop adapter's path mapping and rejects paths outside the vault", async () => {
  const plugin = createTestPlugin();
  const previous = Platform.isDesktopApp;
  Object.assign(Platform, { isDesktopApp: true });
  try {
    expect(desktopFiles(plugin)).toBeUndefined();
    Object.setPrototypeOf(plugin.app.vault.adapter, FileSystemAdapter.prototype);
    Object.assign(plugin.app.vault.adapter, {
      getBasePath: () => "/vault",
      getFullPath: (path: string) => `/vault/${path}`,
    });
    const load = desktopFiles(plugin);
    if (typeof load !== "function") throw new Error("Expected desktop file loader");
    const host = await load();
    expect(await load()).toBe(host);
    expect(host.resolve("folder/file.bin")).toBe("/vault/folder/file.bin");
    expect(() => host.resolve("../outside.bin")).toThrow("Invalid vault file path");
    expect(typeof host.crypto.createCipheriv).toBe("function");
  } finally {
    Object.assign(Platform, { isDesktopApp: previous });
  }
});
