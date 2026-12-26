import { expect, vi } from "bun:test";
import { listing } from "../../../src/host/local";
import { useTestTimers } from "../../support/clock/timers";
import { createDeferred } from "../../support/clock/deferred";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";
import { attachTestStore, testSelection } from "../../support/platform";
import { localFile } from "../../support/scenarios/operations";
import { scheduledRuntime } from "../../support/scheduler";
import { createRealtimeClient, it } from "./helpers";

const selection = { fileRules: { includedHiddenFolders: [".assets"] } };

function emptyScanner() {
  return { listFiles: vi.fn(async () => []), listHiddenFiles: vi.fn(async () => []) };
}

it.for([30_000, 60_000, 180_000])("shares the scheduled %d ms scan with the matching poll", async (interval, { sync }) => {
  useTestTimers();
  const { listFiles, listHiddenFiles } = emptyScanner();
  const onError = vi.fn();
  let delay: number = interval;
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles }, selection, onError, getSyncIntervalMs: () => delay,
  });
  await loop.startScheduledSync();
  await vi.advanceTimersByTimeAsync(2 * interval);
  expect(onError).not.toHaveBeenCalled();
  expect(listFiles).toHaveBeenCalledTimes(3);
  expect(listHiddenFiles).toHaveBeenCalledTimes(interval === 180_000 ? 4 : 0);
  delay = 0;
  await loop.startScheduledSync();
  listHiddenFiles.mockClear();
  listFiles.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledOnce();
  expect(listFiles).not.toHaveBeenCalled();
});

it.for([60_000, 180_000])("keeps the poll deadline during a slow %d ms scheduled cycle", async (interval, { sync }) => {
  useTestTimers();
  const started = createDeferred();
  const gate = createDeferred();
  const listFiles = vi.fn(async () => {
    started.resolve();
    await gate.promise;
    return [];
  });
  const listHiddenFiles = vi.fn(async () => []);
  const loop = await sync.create({ scanner: { listFiles, listHiddenFiles }, selection, getSyncIntervalMs: () => interval });
  const starting = loop.startScheduledSync();
  await started.promise;
  await vi.advanceTimersByTimeAsync(55_000);
  gate.resolve();
  await starting;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listHiddenFiles).toHaveBeenCalledOnce();
  expect(listFiles).toHaveBeenCalledOnce();
});

it("keeps polling after a failed transition from one-minute sync to realtime", async ({ sync }) => {
  useTestTimers();
  const { listFiles, listHiddenFiles } = emptyScanner();
  const onError = vi.fn();
  let delay = 60_000;
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles }, selection, onError, getSyncIntervalMs: () => delay,
  });
  await loop.startScheduledSync();
  delay = 0;
  const error = new Error("failed to switch");
  listFiles.mockRejectedValueOnce(error);
  await loop.startScheduledSync();
  expect(onError).toHaveBeenCalledWith(error);
  await loop.syncFiles();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledOnce();
});

it("retries at the next poll if a matching scheduled scan fails", async ({ sync }) => {
  useTestTimers();
  const { listFiles, listHiddenFiles } = emptyScanner();
  const onError = vi.fn();
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles }, selection, onError, getSyncIntervalMs: () => 180_100,
  });
  await loop.startScheduledSync();
  listFiles.mockRejectedValueOnce(new Error("periodic failure"));
  await vi.advanceTimersByTimeAsync(180_000);
  expect(listHiddenFiles).toHaveBeenCalledTimes(2);
  expect(listFiles).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(100);
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledTimes(2);
  expect(listFiles).toHaveBeenCalledTimes(3);
});

it.for(["success", "failure"])("only reuses a successful listing if the periodic timer fires first (%s)", async (outcome, { store, onTestFinished }) => {
  useTestTimers();
  const { listFiles, listHiddenFiles } = emptyScanner();
  const contentRuntime = createTestContentRuntime();
  const onError = vi.fn();
  const loop = scheduledRuntime({
    realtimeClient: createRealtimeClient(), getSyncIntervalMs: () => 60_000, onError,
  }, {
    ...testSelection(selection), contentRuntime,
    vault: listing({ contentRuntime, scanner: { listFiles, listHiddenFiles } }),
    timer(repeat, delay, fire) {
      if (repeat) {
        const handle = setInterval(fire, delay + 100);
        return () => clearInterval(handle);
      }
      const handle = setTimeout(fire, delay);
      return () => clearTimeout(handle);
    },
  });
  onTestFinished(() => loop.dispose());
  await attachTestStore(loop, store);
  await loop.startScheduledSync();
  if (outcome === "failure") listFiles.mockRejectedValueOnce(new Error("periodic failure"));
  await vi.advanceTimersByTimeAsync(60_100);
  expect(onError).toHaveBeenCalledTimes(outcome === "failure" ? 1 : 0);
  expect(listFiles).toHaveBeenCalledTimes(outcome === "failure" ? 3 : 2);
  expect(listHiddenFiles).not.toHaveBeenCalled();
});

it("preserves the repeating poll and joins a manual sync reentered by timer cancellation", async ({ store, onTestFinished }) => {
  const listFiles = vi.fn(async () => []);
  const contentRuntime = createTestContentRuntime();
  const cancelPoll = vi.fn();
  let joined: Promise<void> | undefined;
  const loop = scheduledRuntime({
    realtimeClient: createRealtimeClient(), getSyncIntervalMs: () => 60_000,
  }, {
    ...testSelection(selection), contentRuntime,
    vault: listing({ contentRuntime, scanner: { listFiles, listHiddenFiles: async () => [] } }),
    timer(repeat, delay) {
      if (repeat) return cancelPoll;
      return () => {
        if (delay === 60_000) joined ??= loop.syncFiles();
      };
    },
  });
  onTestFinished(() => loop.dispose());
  await attachTestStore(loop, store);
  await loop.startScheduledSync();
  expect(cancelPoll).not.toHaveBeenCalled();
  await loop.syncFiles();
  expect(joined).toBeDefined();
  await joined;
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(cancelPoll).not.toHaveBeenCalled();
});

it("uses the full scan that finishes during a metadata poll instead of requeueing it", async ({ sync }) => {
  useTestTimers();
  const gate = createDeferred();
  const listHiddenFiles = vi.fn(async () => [] as ReturnType<typeof localFile>[])
    .mockImplementationOnce(async () => {
      await gate.promise;
      return [localFile(".assets/gone.md", Uint8Array.of(1))];
    });
  const listFiles = vi.fn(async () => []);
  const loop = await sync.create({ scanner: { listFiles, listHiddenFiles }, selection });
  await loop.startScheduledSync();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledOnce();
  await loop.syncFiles();
  expect(listFiles).toHaveBeenCalledTimes(2);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(listHiddenFiles).toHaveBeenCalledTimes(2);
  expect(listFiles).toHaveBeenCalledTimes(2);
});

it("bounds metadata retries if other scans repeatedly supersede a poll", async ({ sync }) => {
  useTestTimers();
  const listFiles = vi.fn(async () => []);
  const listHiddenFiles = vi.fn(async () => [] as ReturnType<typeof localFile>[]);
  const loop = await sync.create({ scanner: { listFiles, listHiddenFiles }, selection });
  await loop.startScheduledSync();
  const supersede = async () => {
    await loop.reconcileOnce();
    return [localFile(".assets/racing.md", Uint8Array.of(1))];
  };
  listHiddenFiles.mockImplementationOnce(supersede).mockImplementationOnce(supersede);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledTimes(2);
  expect(listFiles).toHaveBeenCalledTimes(4);
});

it.for(["unchanged", "added", "failed"])("rechecks a scan still running when a poll falls due (%s)", async (outcome, { sync, store }) => {
  useTestTimers();
  const entered = createDeferred();
  const gate = createDeferred();
  const queued = createDeferred();
  const file = localFile(".assets/late.png", Uint8Array.of(1));
  const files: typeof file[] = [];
  const listFiles = vi.fn(async () => files);
  const listHiddenFiles = vi.fn(async () => files);
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles }, selection, shouldDeferSyncWork: () => true,
    onLocalChangeQueued: queued.resolve, onError: queued.reject,
  });
  await loop.startScheduledSync();
  listFiles.mockImplementationOnce(async () => {
    const before = [...files];
    entered.resolve();
    await gate.promise;
    if (outcome === "failed") throw new Error("listing failed");
    return before;
  });
  const scan = loop.reconcileOnce();
  await entered.promise;
  if (outcome === "added") files.push(file);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).not.toHaveBeenCalled();
  gate.resolve();
  if (outcome === "failed") await expect(scan).rejects.toThrow("listing failed");
  else await scan;
  await vi.advanceTimersByTimeAsync(1);
  expect(listHiddenFiles).toHaveBeenCalledTimes(outcome === "failed" ? 0 : 1);
  expect(listFiles).toHaveBeenCalledTimes(outcome === "unchanged" ? 2 : 3);
  if (outcome === "added") {
    await queued.promise;
    expect(await store.listDirtyEntries()).toMatchObject([{ op: "upsert" }]);
  }
});
