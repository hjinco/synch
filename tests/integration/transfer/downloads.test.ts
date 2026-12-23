import { expect, it, vi } from "bun:test";
import { cli } from "../../harness/clients/cli";
import { seedLegacy } from "../../harness/legacy";
import { digest, wasm } from "../../harness/wasm";
import { MiB, scratch, transferFixture } from "./fixture";

const setup = transferFixture();

it("installs large original v2 envelopes over v3 on both Wasm and CLI", async () => {
  const { baseUrl, remote, bearer } = await setup();
  if (!bearer) throw new Error("Missing local test session");
  const note = new TextEncoder().encode("before cutover");
  const large = new Uint8Array(10 * MiB).fill(73);
  await seedLegacy(baseUrl, remote, { "note.md": note, "large.png": large });
  const mobile = await wasm(baseUrl, remote);
  const urls: string[] = [];
  mobile.device.network.controls.beforeRequest((input) => {
    urls.push(input.url);
  });
  await mobile.device.connect();
  await mobile.device.sync();
  mobile.check();
  expect(await mobile.vault.readText("note.md")).toBe("before cutover");
  expect(digest(await mobile.vault.readBytes("large.png"))).toBe(digest(large));
  expect(await mobile.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
  expect(urls.some((url) => url.includes("/blobs/"))).toBe(false);
  const objects = urls.filter((url) => url.includes("/objects/"));
  expect(objects).toHaveLength(2);
  expect([...new URL(objects[0]).searchParams.keys()].sort()).toEqual(["entryId", "revision"]);
  const receiver = await cli(baseUrl, bearer, remote.id);
  expect(await receiver.sync()).toMatchObject({ cursor: 2 });
  expect(await receiver.note()).toBe("before cutover");
  expect(await receiver.digest()).toBe(digest(large));
});

it("restarts a cancelled whole GET and rejects a damaged final tag before installing", async () => {
  const { baseUrl, remote } = await setup();
  const bytes = new Uint8Array(8 * MiB + 1).fill(43);
  const limit = 16 * MiB;
  await seedLegacy(baseUrl, remote, { "fits.png": bytes });
  const first = await wasm(baseUrl, remote, undefined, undefined, limit);
  const { vault, store } = first;
  const urls: string[] = [];
  for (const failure of ["cancel", "tag", null]) {
    const before = urls.length;
    const peer = failure === "cancel" ? first : await wasm(baseUrl, remote, vault, store, limit);
    peer.device.network.controls.afterResponse((input, reply) => {
      if (input.url.includes("/objects/") && reply.status === 200) {
        urls.push(input.url);
        if (failure === "cancel") peer.budget.dispose(new Error("Cancelled whole download"));
        if (failure === "tag") {
          const body = new Uint8Array(reply.arrayBuffer!);
          body[body.length - 1] ^= 1;
        }
      }
    });
    const result = await peer.device.runtime.syncOnce(undefined);
    // A failed pull may retry the same revision in this drain.
    expect(urls.length - before).toBeGreaterThanOrEqual(1);
    expect(urls.length - before).toBeLessThanOrEqual(failure === "tag" ? 2 : 1);
    expect(result.complete).toBe(failure === null);
    expect(await vault.exists("fits.png")).toBe(failure === null);
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: failure ? 0 : 1 });
    if (!failure) peer.check(scratch + 2 * (bytes.length + 33) + bytes.length - limit);
    await peer.close();
  }
  expect(new Set(urls).size).toBe(1);
  expect(digest(await vault.readBytes("fits.png"))).toBe(digest(bytes));
});

it("holds a cancelled whole download until the WebCrypto operation settles", async () => {
  const { baseUrl, remote } = await setup();
  const bytes = new TextEncoder().encode("still verifying");
  await seedLegacy(baseUrl, remote, { "note.md": bytes });
  const peer = await wasm(baseUrl, remote);
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const delayed = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    if (args[2].byteLength === bytes.length + 16) {
      pending.resolve();
      await release.promise;
    }
    return decrypt(...args);
  });
  try {
    const sync = peer.device.runtime.syncOnce(undefined);
    await Promise.race([
      pending.promise,
      sync.then(() => {
        throw new Error("No legacy verification");
      }),
    ]);
    peer.budget.dispose(new Error("Cancel during WebCrypto"));
    expect((await sync).complete).toBe(false);
    expect((peer.budget as typeof peer.budget & { isIdle(): boolean }).isIdle()).toBe(false);
    expect(await peer.vault.exists("note.md")).toBe(false);
  } finally {
    release.resolve();
    delayed.mockRestore();
    await peer.close();
  }
  expect(await peer.vault.exists("note.md")).toBe(false);
});
