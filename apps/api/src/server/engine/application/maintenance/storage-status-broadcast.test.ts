import { expect, it } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { createStorageStatusBroadcast } from "./storage-status-broadcast";

it("sends the latest usage once and cancels outstanding notifications on dispose", () => {
  const runtime = createTestRuntime(0);
  const received: number[] = [];
  let usage = 100;
  const broadcast = createStorageStatusBroadcast(
    runtime,
    () => ({ storageUsedBytes: usage, storageLimitBytes: 1_000 }),
    ({ storageStatus }) => received.push(storageStatus.storageUsedBytes),
    300,
  );
  broadcast.notifyStorageStatusChanged();
  runtime.advanceTo(200);
  usage = 201;
  broadcast.notifyStorageStatusChanged();
  runtime.advanceTo(299);
  expect(received).toEqual([]);
  runtime.advanceTo(300);
  expect(received).toEqual([201]);
  broadcast.notifyStorageStatusChanged();
  broadcast.dispose();
  runtime.advanceTo(600);
  expect(received).toEqual([201]);
});
