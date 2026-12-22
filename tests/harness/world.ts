import { createHash } from "node:crypto";
import { expect, vi } from "bun:test";
import { createVault, type TestVault } from "@synch/sync-testkit/account";
import { Device } from "./device";

type Files = Readonly<Record<string, string | Uint8Array>>;

// Waiting must not wake a stalled scheduler. Inspect local progress only.
export async function waitForAutomaticSync(
  devices: readonly Pick<Device, "name" | "store" | "runtime">[], target: number, timeout = 10_000,
) {
  await vi.waitFor(async () => {
    for (const device of devices) {
      const cursor = await device.store.getCursor();
      const pending = await device.runtime.hasPendingMutations();
      if (cursor !== target || pending || device.runtime.hasInFlightSyncWork()) {
        throw new Error(`${device.name}: expected idle at cursor ${target}, observed ${cursor}, pending=${pending}`);
      }
    }
  }, { timeout });
}

export async function syncAndSettle(...devices: Device[]) {
  for (const device of devices) await device.sync();
  for (const device of new Set(devices)) {
    await expect.poll(() => device.runtime.hasPendingMutations()).toBe(false);
    expect(device.errors).toEqual([]);
  }
}

async function snapshot(device: Device) {
  const files = await device.snapshot();
  const ids = Object.fromEntries(await Promise.all(Object.keys(files).map(async path =>
    [path, await device.runtime.getEntryIdForPath(path)] as const)));
  return { files, ids, cursor: await device.store.getCursor() };
}

function writes(device: Device) {
  return { uploads: device.network.uploads.length, commits: device.network.commitSizes.length };
}

// Only check settled devices. During convergence the vault and its store can
// still be applying a download, and a legacy conflict copy can stay untracked.
async function checkedSnapshot(device: Device) {
  const state = await snapshot(device);
  const remaining = new Map(Object.entries(state.ids));
  const [entries] = await device.store.readEntries(["all"]);
  for (const { localPathKey, entryId, localHash, localV3 } of entries) {
    // Tombstones can retain their old name without a visible local path.
    if (localPathKey == null) continue;
    if (remaining.get(localPathKey) !== entryId) {
      throw new Error(`${device.name}: unexpected local entry at ${localPathKey}`);
    }
    remaining.delete(localPathKey);
    // Legacy entries may lack a digest.
    if ((localV3 || localHash != null) &&
      createHash("sha256").update(state.files[localPathKey], "base64").digest("hex") !== localHash) {
      throw new Error(`${device.name}: stale file contents at ${localPathKey}`);
    }
  }
  for (const [path, id] of remaining) {
    if (id) throw new Error(`${device.name}: missing local entry at ${path}`);
  }
  expect(await device.runtime.hasPendingMutations()).toBe(false);
  expect(device.errors).toEqual([]);
  return state;
}

async function replicaStates(devices: readonly Device[]) {
  const result = await Promise.all(devices.map(async device => ({
    snapshot: await checkedSnapshot(device), writes: writes(device),
  })));
  for (const { snapshot } of result.slice(1)) expect(snapshot.cursor).toBe(result[0].snapshot.cursor);
  return result;
}

/** Wasm sessions with independent vaults and stores on a real test server. */
export class SyncWorld {
  private readonly devices: Device[] = [];

  private constructor(private readonly baseUrl: string, readonly remote: TestVault) {}

  static async pair(baseUrl: string, cookie: string) {
    const world = new SyncWorld(baseUrl, await createVault(baseUrl, cookie));
    try {
      await world.add("A", world.remote.key);
      await world.add("B", await world.remote.unlock());
      return world;
    } catch (error) {
      await world.close();
      throw error;
    }
  }

  /** Resolve by index on every action. A restart replaces the device instance. */
  async participants(names: readonly string[]) {
    const indices = new Map(names.map((name, index) => [name, index]));
    if (this.devices.length !== 2 || names.length < 2 || indices.size !== names.length) {
      throw new Error("Expected a fresh pair and unique participants");
    }
    for (const name of names.slice(2)) await this.add(name, await this.remote.unlock());
    return (name: string) => {
      const index = indices.get(name);
      if (index === undefined) throw new Error("Unknown device " + name);
      return this.devices[index];
    };
  }

  get a() { return this.devices[0]; }
  get b() { return this.devices[1]; }

  private async add(name: string, key: Uint8Array, previous?: Device) {
    const device = new Device(name, this.baseUrl, this.remote, key, previous?.vault, previous?.store);
    if (previous) {
      device.copySettingsFrom(previous);
      this.devices[this.devices.indexOf(previous)] = device;
    } else {
      this.devices.push(device);
    }
    await device.initialize(this.remote);
    return device;
  }

  /** Reopen the persisted vault and store with a new, disconnected runtime. */
  async reopen(device: Device) {
    if (!this.devices.includes(device)) throw new Error("Device is not part of this world");
    const key = await this.remote.unlock();
    await device.close();
    return this.add(device.name, key, device);
  }

  async seed(files: Files, { connected = false } = {}) {
    await this.a.connect();
    for (const [path, value] of Object.entries(files)) await this.a.write(path, value);
    await syncAndSettle(this.a);
    for (const device of this.devices.slice(1)) {
      await device.connect();
      await syncAndSettle(device);
    }
    const ids = await this.expectFiles(files);
    if (!connected) {
      for (const device of this.devices) await device.disconnect();
    }
    return ids;
  }

  waitForAutomaticSync(target: number, timeout?: number) {
    return waitForAutomaticSync(this.devices, target, timeout);
  }

  async syncInOrder(...order: Device[]) {
    if (order.length < 2 || new Set(order).size !== order.length || order.some(d => !this.devices.includes(d))) {
      throw new Error("Sync order requires at least two different devices in this world");
    }
    for (const peer of order) {
      await peer.connect();
      await syncAndSettle(peer);
    }
    // Let earlier editors catch up after the last one has published.
    await syncAndSettle(...order.slice(0, -1));
  }

  /** Let all sessions reconnect together. Require a quiet round at one cursor. */
  async converge() {
    await Promise.all(this.devices.map(device => device.connect()));
    for (let pass = 0; pass < this.devices.length + 3; pass++) {
      const before = this.devices.map(writes);
      for (const device of this.devices) await device.sync();
      const pending = await Promise.all(this.devices.map(device => device.runtime.hasPendingMutations()));
      if (pending.some(Boolean)) continue;
      const states = await Promise.all(this.devices.map(snapshot));
      if (states.some(state => state.cursor !== states[0].cursor)) continue;
      const quiet = this.devices.every((device, i) => {
        const after = writes(device);
        return before[i].commits === after.commits && before[i].uploads === after.uploads;
      });
      if (!quiet) continue;
      for (const state of states.slice(1)) expect(state).toEqual(states[0]);
      return;
    }
    throw new Error("Sync failed to converge after reconnecting all devices");
  }

  /** Read-only. Check paths, bytes, identity and cursor on every replica. */
  async expectFiles(expected: Files) {
    const files = Object.fromEntries(Object.entries(expected).map(([path, bytes]) =>
      [path, Buffer.from(bytes).toString("base64")]));
    const reference = await checkedSnapshot(this.a);
    expect(reference.files).toEqual(files);
    const ids = new Map<string, string>();
    for (const [path, id] of Object.entries(reference.ids)) {
      if (!id) throw new Error(`Missing entry ID for ${path}`);
      ids.set(path, id);
    }
    expect(new Set(ids.values()).size).toBe(ids.size);
    for (const device of this.devices.slice(1)) expect(await checkedSnapshot(device)).toEqual(reference);
    return ids;
  }

  /** A clean device must restore the vault entirely from the server. */
  async join() {
    const existing = this.devices.slice();
    const before = await replicaStates(existing);
    const device = await this.add(`Fresh ${this.devices.length - 1}`, await this.remote.unlock());
    await device.connect();
    await syncAndSettle(device);
    expect(writes(device)).toEqual({ uploads: 0, commits: 0 });
    expect(await checkedSnapshot(device)).toEqual(before[0].snapshot);
    expect(await replicaStates(existing)).toEqual(before);
    return device;
  }

  // Legacy conflict copies can be device-local. Check each device against
  // its own prior state, independently of the cross-device assertion above.
  async resyncAndExpectStable() {
    const before = await replicaStates(this.devices);
    await syncAndSettle(...this.devices, this.a);
    expect(await replicaStates(this.devices)).toEqual(before);
    for (const device of this.devices) await device.disconnect();
    for (const device of this.devices) await device.connect();
    await syncAndSettle(...this.devices, this.a);
    expect(await replicaStates(this.devices)).toEqual(before);
  }

  async debug() { return Promise.all(this.devices.map(device => device.debug())); }

  async close() {
    const devices = this.devices.splice(0);
    await Promise.all(devices.map(device => device.close()));
  }
}
