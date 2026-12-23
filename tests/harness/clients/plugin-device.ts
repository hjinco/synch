import { expect } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { CONFIG_DIR } from "../device";
import { observeStore } from "../observations";
import type { TestDevice } from "../../contracts/typescript/runner";
import type { pluginPeer } from "./plugin-peer";

type PluginPeer = Awaited<ReturnType<typeof pluginPeer>>;
type Session = Omit<PluginPeer, "restart">;

async function pluginFiles(peer: Session) {
  const { storage } = peer.vault;
  const files = new Map<string, Buffer>();
  async function visit(folder: string) {
    const items = await storage.list(folder);
    for (const path of items.files) files.set(path, Buffer.from(await storage.readBinary(path)));
    for (const path of items.folders) {
      if (path !== CONFIG_DIR && path !== ".trash") await visit(path);
    }
  }
  await visit("");
  return files;
}

export async function observePlugin(peer: Session) {
  const state = await observeStore(
    peer.name,
    peer.store,
    await pluginFiles(peer),
    async (path) => (await peer.store.getEntryByPath(path))?.entryId ?? null,
  );
  expect(peer.errors, peer.name).toEqual([]);
  return { ...state, pending: state.pending || (await peer.pending()), inFlight: peer.inFlight() };
}

/** Every action targets the current load of the same Obsidian vault. */
export async function pluginDevice(initial: PluginPeer) {
  const baseline = await pluginFiles(initial);
  let current: Session = initial;
  const actions: TestDevice = {
    write: (path, bytes) => current.vault.save(path, bytes),
    writeUnnoticed: (path, bytes) => current.vault.storage.writeBinary(path, bytes.slice().buffer),
    rename: (from, to) => current.vault.rename(from, to),
    remove: (path) => current.vault.remove(path),
    manualSync: () => current.sync(),
    async reopen() {
      const draft = await pluginFiles(current);
      if (current === initial) {
        // An active store must persist observed edits before any startup scan.
        if (!isDeepStrictEqual(baseline, draft)) await expect.poll(current.pending).toBe(true);
        await current.expectOffline();
      }
      // Offline startup defers opening the store. New edits can exist only on
      // disk until the first online scan, across any number of restarts.
      const pending = await current.pending();
      current = await initial.restart({ offline: true });
      await current.connect();
      expect(current.state()).toBe("offline");
      expect(await current.pending()).toBe(pending);
      expect(await pluginFiles(current)).toEqual(draft);
    },
  };
  return {
    ...actions,
    get current() {
      return current;
    },
    async reconnect() {
      if (current === initial) await current.reconnect();
      else current.resume();
      await current.waitForSync();
    },
  };
}
