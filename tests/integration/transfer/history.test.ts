import { expect, it, vi } from "bun:test";
import { seedLegacy } from "../../harness/legacy";
import { wasm } from "../../harness/wasm";
import { MiB, transferFixture } from "./fixture";

const setup = transferFixture();

it("previews a retained whole revision after conversion without changing the current file", async () => {
  const { baseUrl, remote } = await setup();
  const path = "older.md";
  await seedLegacy(baseUrl, remote, { [path]: new TextEncoder().encode("original") });
  const { device, vault, store } = await wasm(baseUrl, remote);
  await device.connect();
  await device.sync();
  vault.seedText(path, "new version");
  await device.runtime.reconcileOnce();
  await device.sync();
  const before = await store.readSyncConnection();
  const page = await device.runtime.listEntryVersionsForPath(path, null, 25);
  const version = page!.versions.find(v => v.sourceRevision === 1)!;
  expect(version).toMatchObject({ reason: "auto", sourceRevision: 1, contentRef: { rootKind: "whole" }, rootCipherBytes: 41 });
  const preview = (sourceRevision: number) => device.runtime.previewEntryVersionForPath(path, { ...version, sourceRevision });
  await expect(preview(2)).rejects.toBeDefined();
  await expect(preview(1)).resolves.toMatchObject({ status: "text", path, text: "original", reason: "auto" });
  expect(await vault.readText(path)).toBe("new version");
  expect(await store.readSyncConnection()).toEqual(before);
});

it.each([100, 8 * MiB + 1])("previews a deleted v3 revision of %i bytes after a constrained restart", async size => {
  const { baseUrl, remote } = await setup();
  const path = "deleted.md";
  const text = "a".repeat(size);
  const first = await wasm(baseUrl, remote);
  first.vault.seedText(path, text);
  await first.device.connect();
  await first.device.runtime.reconcileOnce();
  await first.device.sync();
  await first.device.remove(path);
  await first.device.sync();
  const page = await first.device.runtime.listDeletedEntries(null, 25);
  expect(page.entries).toMatchObject([{ path }]);
  const id = page.entries[0].entryId;
  await first.close();
  const small = await wasm(baseUrl, remote, first.vault, first.store, 10 * MiB);
  await small.device.connect();
  await expect(small.device.runtime.previewDeletedEntry(id, path)).rejects.toThrow(/memory budget/);
  await small.close();
  const next = await wasm(baseUrl, remote, first.vault, first.store, 112 * MiB);
  await next.device.connect();
  const preview = await next.device.runtime.previewDeletedEntry(id, path);
  expect(preview.status === "text" && preview.text === text).toBe(true);
  expect(await first.vault.exists(path)).toBe(false);
});

it.each([1, 2])("bounds recovery when the server cancels an upload %i time(s)", async losses => {
  const { baseUrl, remote } = await setup();
  const { device, vault, store } = await wasm(baseUrl, remote);
  vault.seedText("retry.md", "keep");
  const events = vi.spyOn(device.diagnostics, "record");
  const transfers = new Set<string>();
  device.network.controls.afterResponse(async (input, reply) => {
    if (input.method !== "PUT" || reply.status >= 300 || transfers.size >= losses) return;
    // Close the active transfer after the bytes arrive but before commit.
    transfers.add(input.url);
    const cancelled = await device.network.controls.request({
      method: "DELETE", url: input.url, headers: input.headers,
    });
    expect(cancelled.status).toBe(204);
  });
  const result = await device.runtime.syncOnce(undefined);
  expect(transfers.size).toBe(losses);
  expect(device.network.uploads).toHaveLength(2);
  expect(device.network.commitSizes).toEqual([1, 1]);
  expect(result.complete).toBe(losses === 1);
  expect(await store.getCursor()).toBe(losses === 1 ? 1 : 0);
  expect(await store.listDirtyEntries()).toHaveLength(losses === 1 ? 0 : 1);
  expect(await vault.readText("retry.md")).toBe("keep");
  expect(events.mock.calls.some(([event]) => event.type === "retry_scheduled")).toBe(false);
  if (losses === 2) {
    expect(device.errors).toContainEqual(expect.objectContaining({ code: "upload_expired" }));
  } else {
    expect(device.errors).toEqual([]);
  }
});

it.each(["quota", "temporary"])("reports a %s rejection without losing the staged v3 upload", async fault => {
  const { baseUrl, remote } = await setup();
  const peer = await wasm(baseUrl, remote);
  const { device, vault, store } = peer;
  vault.seedText("retry.md", "keep");
  const events = vi.spyOn(device.diagnostics, "record");
  const result = await device.network.controls.failUpload(
    fault === "quota" ? "quota_exceeded" : "unavailable",
    () => device.runtime.syncOnce(undefined),
  );
  expect(result.complete).toBe(false);
  const signals = events.mock.calls.map(([event]) => event)
    .filter(e => e.type === "retry_scheduled" || e.type === "storage_quota_exceeded");
  expect(signals).toEqual(fault === "quota" ? [{ type: "storage_quota_exceeded" }] :
    [{ type: "retry_scheduled", attempt: 1, delayMs: 1000 }]);
  expect(await store.getCursor()).toBe(0);
  expect(await store.readEntries(["all"])).toEqual([[]]);
  expect(await store.listDirtyEntries()).toHaveLength(1);
  await peer.close();
  const next = await wasm(baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.getCursor()).toBe(1);
  const [[synced]] = await store.readEntries(["all"]);
  expect(synced).toMatchObject({ localPath: "retry.md", baseRevision: 1 });
  expect(synced.pendingStatus).toBeUndefined();
  expect(await vault.readText("retry.md")).toBe("keep");
});

it("leaves an unsupported create unrequested until the snapshot host supports it", async () => {
  const { baseUrl, remote } = await setup();
  const sender = await wasm(baseUrl, remote);
  sender.vault.seedText("retry.md", "unchanged");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const { device, store, vault } = await wasm(baseUrl, remote);
  const events = vi.spyOn(device.diagnostics, "record");
  const http = vi.fn();
  device.network.controls.beforeRequest(input => { http(input); });
  vault.blockWrites.create = false;
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
  expect(await store.getCursor()).toBe(0);
  expect(await store.readEntries(["all"])).toEqual([[]]);
  expect(await vault.exists("retry.md")).toBe(false);
  expect(http).not.toHaveBeenCalled();
  expect(events).toHaveBeenCalledWith({ type: "installation_deferred", reason: "unsupported_write" });
  expect(events.mock.calls.some(([e]) => e.type === "storage_quota_exceeded" || e.type === "retry_scheduled")).toBe(false);
  vault.blockWrites.create = true;
  await device.runtime.pullOnlyOnce();
  expect(http).toHaveBeenCalled();
  expect(await vault.readText("retry.md")).toBe("unchanged");
  expect(await store.getCursor()).toBe(1);
});
