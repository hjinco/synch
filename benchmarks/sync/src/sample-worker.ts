import { attachVault } from "@synch/sync-testkit/account";
import { applyChanges, type Fixture } from "./fixtures";
import { Device } from "./device";
import type { Scenario } from "./profiles";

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
  | { type: "measure"; scenario: Scenario; paths?: string[]; files?: number }
  | { type: "verify"; targetCursor: number }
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
    const { measureReconcile } = await import("./reconcile");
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
      break;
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
