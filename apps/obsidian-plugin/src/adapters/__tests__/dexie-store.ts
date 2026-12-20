import { onTestFinished } from "bun:test";
import { createTestPlugin } from "../../test-support/test-plugin";
import { createDexieSyncStore } from "../dexie-store";

export function createPlugin() {
  const plugin = createTestPlugin({ configDir: ".obsidian" });
  plugin.saveData = async () => {
    throw new Error("dexie sync store should not write plugin data");
  };
  return plugin;
}

export async function openTestStore() {
  const store = await createDexieSyncStore(createPlugin());
  onTestFinished(() => store.close());
  return store;
}
