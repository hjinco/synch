import { type App, Platform, requireApiVersion } from "obsidian";

export function statusButtonPlacement(app: App): "unsupported" | "available" | "pinned" {
  if (!Platform.isMobile || !Platform.isPhone || !requireApiVersion("1.16.0")) return "unsupported";
  const classes = activeDocument.body.classList;
  if (classes.contains("has-native-bar")) return "unsupported";
  if (!classes.contains("has-native-chrome") && !classes.contains("is-native-sheet")) return "unsupported";

  // Obsidian 1.16 keeps pinned commands in the vault's in-memory config.
  // This key is undocumented. Never write it or assume a custom list exists.
  const vault = app.vault as { config?: { mobileNavbarCommands?: unknown } };
  const commands = vault?.config?.mobileNavbarCommands;
  return Array.isArray(commands) && commands.includes("synch:show-sync-status") ? "pinned" : "available";
}
