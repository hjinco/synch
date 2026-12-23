import { attachVault } from "@synch/sync-testkit/account";
import { createHash } from "node:crypto";
import { listEntries } from "@synch/sync-runtime/testing";
import { applyChanges, expectedHash, type Fixture } from "./fixtures";
import { Device } from "./device";
import type { Scenario } from "../planning/profiles";

export type Command =
  | {
      type: "reconcile";
      directory: string;
      fixture: Fixture;
      widths?: Scenario["widths"];
      reopen?: boolean;
    }
  | {
      type: "init";
      indexed?: boolean;
      measureHttp?: boolean;
      memoryMiB?: number;
      localWork?: Scenario["localWork"];
      directory: string;
      baseUrl: string;
      cookie: string;
      vaultId: string;
      key: number[];
    }
  | { type: "queue"; paths: string[]; priorityEdits?: number }
  | { type: "sync" }
  | { type: "change"; fixture: Fixture }
  | { type: "edits"; changes: Fixture; move: boolean }
  | { type: "measure"; scenario: Scenario; actions?: string[]; paths?: string[]; files?: number }
  | { type: "verify"; targetCursor: number; expected?: Fixture }
  | { type: "close" };
let device: Device | undefined;
async function handle(command: Command) {
  if (command.type === "init") {
    const remote = attachVault(
      command.baseUrl,
      command.cookie,
      command.vaultId,
      new Uint8Array(command.key),
    );
    // Every receiver independently fetches and unwraps the real server envelope.
    const store = command.indexed
      ? new (await import("./initial-store")).InitialStore(undefined, null)
      : undefined;
    device = new Device(
      command.directory,
      command.baseUrl,
      remote,
      await remote.unlock(),
      command,
      store,
    );
    await device.initialize(remote);
    await device.connect();
    return { cursor: device.cursor, policy: device.policy };
  }
  if (command.type === "reconcile") {
    const { measureReconcile } = await import("../measurement/reconcile");
    return measureReconcile(command.directory, command.fixture, command.widths, command.reopen);
  }
  if (command.type === "close") {
    await device?.close();
    device = undefined;
    return;
  }
  if (!device) throw new Error("Worker is not initialized");
  switch (command.type) {
    case "queue":
      await device.queue(command.paths, command.priorityEdits);
      break;
    case "sync":
      await device.sync();
      return device.cursor;
    case "change":
      await applyChanges(command.fixture, device.vault.directory);
      await device.queue(command.fixture.entries.filter((e) => e.changed).map((e) => e.path));
      await device.sync();
      return device.cursor;
    case "edits":
      return device.prepareEdits(command.changes, command.move);
    case "measure":
      try {
        return {
          metrics: await device.measure(command.scenario, command.paths, command.files),
          cursor: device.cursor,
          foregroundIndex: device.foregroundIndex,
        };
      } catch (error) {
        return {
          metrics: {
            ...device.metrics.snapshot(),
            pageRequests: device.pageRequests,
            downloadRequests: device.downloadRequests,
            downloadedBytes: device.downloadedBytes,
          },
          cursor: device.cursor,
          error: String(error),
        };
      }
    case "verify": {
      if (
        (await device.store.getCursor()) !== command.targetCursor ||
        (await device.runtime.hasPendingMutations())
      )
        throw new Error("Final state mismatch");
      if (!command.expected) break;
      const expected = command.expected;
      const rows = await listEntries(device.store);
      const byPath = new Map(rows.map((row) => [row.path, row]));
      if (
        rows.length !== expected.entries.length ||
        new Set(rows.map((r) => r.entryId)).size !== rows.length ||
        (await device.store.listDirtyEntries()).length
      )
        throw new Error("Incomplete foreground store");
      const identities = createHash("sha256");
      for (const entry of expected.entries) {
        const row = byPath.get(entry.path);
        if (
          !row ||
          row.deleted ||
          row.revision !== (entry.changed ? 2 : 1) ||
          row.hash !== expectedHash(expected, entry, true)
        )
          throw new Error("Foreground revision mismatch");
        identities.update(JSON.stringify([entry.path, row.entryId]));
      }
      return identities.digest("hex");
    }
  }
}
let pending = Promise.resolve();
process.on("message", (message: { id: number; command: Command }) => {
  pending = pending.then(async () => {
    try {
      const value = await handle(message.command);
      process.send?.({ id: message.id, value });
    } catch (error) {
      process.send?.({ id: message.id, error: String(error) });
    }
  });
});
process.on("disconnect", () => {
  void device?.close().finally(() => process.exit());
});
