import { expect, it } from "vitest";
import type { BlobObjectRepository } from "../../src/server/engine";
import type { SocketGateway } from "../../src/server/modules/sync";
import { envelope } from "./metadata-envelope";
import { batchChecks } from "./v3-batch-checks";
import { combinedChecks } from "./v3-combined-checks";
import { concurrencyChecks } from "./v3-concurrency-checks";
import { lifecycleChecks } from "./v3-lifecycle-checks";
import { publicationChecks } from "./v3-publication-checks";
import { socketLoadChecks } from "./v3-socket-load";
import { transferChecks } from "./v3-transfer-checks";
import { download, publish } from "./v3-binary";
import {
  child,
  expectCiphertext,
  id,
  json,
  manifestReader,
  mutation,
  object,
  plan,
  type Plan,
  type TestObject,
  type TransferClient,
} from "./v3-client";
import {
  commit,
  hello,
  history,
  states,
  type LifecycleFixture,
  type SyncFixture,
} from "./v3-socket";

const byId = (a: { blobId: string }, b: { blobId: string }) =>
  a.blobId < b.blobId ? -1 : a.blobId > b.blobId ? 1 : 0;
const size = (items: TestObject[]) => items.reduce((total, item) => total + item.sizeBytes, 0);

async function memberPage(response: Promise<Response>, expected: TestObject[]) {
  const data = (await json(response)) as { children: unknown[]; after: string | null };
  expect(data.children).toEqual(
    expected.map(({ blobId, kind, sizeBytes }) => ({ blobId, kind, sizeBytes })),
  );
  return data.after;
}

async function sealManifest(owner: TransferClient, input: Plan, page: TestObject) {
  await json(owner.put(input, page));
  await json(owner.put(input, input.root));
  expect(await json(owner.seal(input))).toMatchObject({ phase: "sealed", missingCount: 0 });
}

export function integrationChecks(
  setup: SyncFixture,
  runtime: {
    withMaintenance: LifecycleFixture;
    storage: BlobObjectRepository;
    gateway: SocketGateway;
  },
) {
  transferChecks(setup, runtime.withMaintenance);
  publicationChecks(runtime.withMaintenance);
  combinedChecks(setup);
  batchChecks(setup);
  concurrencyChecks(setup, runtime.gateway);
  socketLoadChecks(setup, runtime.storage);
  lifecycleChecks(runtime.withMaintenance, runtime.storage);

  it("round-trips authenticated note bytes and metadata through different devices", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    // The test owns these keys. The server only sees opaque payloads.
    const key = await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
    const encode = (text: string) => new TextEncoder().encode(text);
    const nonce = () => crypto.getRandomValues(new Uint8Array(12));
    const note = encode("# 동기화\n\n[[Shared note]] 🔒");
    const file = plan(object("block", note.length + 16));
    const { vaultId } = owner;
    const { entryId, root } = file;
    const block = {
      name: "AES-GCM",
      iv: nonce(),
      additionalData: encode([vaultId, root.kind, root.blobId].join("/")),
    };
    root.bytes.set(new Uint8Array(await crypto.subtle.encrypt(block, key, note)));
    const metadata = encode(JSON.stringify({ path: "테스트/노트.md", size: note.length }));
    const revision = {
      name: "AES-GCM",
      iv: nonce(),
      additionalData: encode([vaultId, entryId, 1, root.kind, root.blobId].join("/")),
    };
    const sealed = await crypto.subtle.encrypt(revision, key, metadata);
    const encryptedMetadata = JSON.stringify({
      version: 2,
      nonce: Buffer.from(revision.iv).toString("base64"),
      ciphertext: Buffer.from(sealed).toString("base64"),
    });
    expect(await publish(writer, file, encryptedMetadata)).toMatchObject({
      status: "accepted",
      revision: 1,
    });
    const listing = await states(reader);
    expect(listing).toMatchObject({
      entries: [{ entryId, revision: 1, contentRef: mutation(file).contentRef, encryptedMetadata }],
    });
    const [entry] = listing.entries as { encryptedMetadata: string }[];
    const received = JSON.parse(entry.encryptedMetadata) as { nonce: string; ciphertext: string };
    const decrypted = await crypto.subtle.decrypt(
      { ...revision, iv: Buffer.from(received.nonce, "base64") },
      key,
      Buffer.from(received.ciphertext, "base64"),
    );
    expect(new Uint8Array(decrypted)).toEqual(metadata);
    const response = await download(reader, file);
    expect(response).toMatchObject({ type: "object_data", entryId, rootId: root.blobId });
    const contents = await crypto.subtle.decrypt(
      block,
      key,
      response.bytes as Uint8Array<ArrayBuffer>,
    );
    expect(new Uint8Array(contents)).toEqual(note);
    await expectCiphertext(peer.direct(root.blobId, entryId, 1), root);
  });

  it(
    "serves a shared page through two revisions with scoped cursors and device leases",
    { timeout: 60_000 },
    async () => {
      const { owner, peer } = await setup();
      const socket = await hello(owner);
      const first = plan(object("manifest", 96));
      const { root, entryId } = first;
      const page = object("page", 64);
      const blocks = Array.from({ length: 257 }, (_, i) => {
        const block = object("block", 33 + (i % 20));
        block.bytes[0] = i % 256;
        return block;
      }).sort(byId);
      const empty = plan(object("block", 32));
      await json(owner.begin(empty));
      await json(owner.begin(first, "page", 1));
      await json(owner.declare(first, [child(page, "new", blocks.length)]));
      const head = blocks.slice(0, 256);
      const declare = () =>
        owner.declare(
          first,
          head.map((item) => child(item)),
          page.blobId,
        );
      expect(await json(declare())).toMatchObject({ nextBatch: 1, replay: false });
      expect(await json(declare())).toMatchObject({ nextBatch: 1, replay: true });
      const tail = blocks[256];
      await json(owner.declare(first, [child(tail)], page.blobId, 1));
      const status = (await json(owner.status(first, "?parentId=" + page.blobId))) as {
        after: string;
      };
      expect(status.after).toEqual(expect.any(String));
      expect(
        await json(owner.status(first, "?parentId=" + page.blobId + "&after=" + status.after)),
      ).toMatchObject({ after: null, children: [{ blobId: tail.blobId, state: "missing" }] });
      for (let i = 0; i < blocks.length; i += 4) {
        await Promise.all(
          blocks.slice(i, i + 4).map((block) => json(owner.put(first, block, page.blobId))),
        );
      }
      await sealManifest(owner, first, page);
      const saved = mutation(first);
      expect(await commit(socket, saved, mutation(empty))).toMatchObject({
        cursor: 2,
        results: [
          { status: "accepted", cursor: 1 },
          { status: "accepted", cursor: 2 },
        ],
      });
      await expectCiphertext(peer.direct(empty.root.blobId, empty.entryId, 1), empty.root);
      expect(await json(peer.direct(root.blobId, entryId, 1), 409)).toMatchObject({
        error: "invalid_root_kind",
      });

      const old = manifestReader(peer, root.blobId);
      expect(await json(old.get(root.blobId), 409)).toMatchObject({ error: "read_expired" });
      await json(old.acquire(entryId, 1));
      const other = manifestReader(owner, root.blobId, old.readId);
      for (const operation of [
        () => other.members(),
        () => other.get(root.blobId),
        () => other.release(),
      ]) {
        expect(await json(operation(), 403)).toMatchObject({ error: "read_forbidden" });
      }
      expect(await memberPage(old.members(), [page])).toBeNull();
      const after = await memberPage(old.members(page.blobId), head);
      expect(after).toEqual(expect.any(String));
      expect(await memberPage(old.members(page.blobId, after!), [tail])).toBeNull();
      expect(await json(old.members(page.blobId, status.after), 400)).toMatchObject({
        error: "invalid_cursor",
      });
      expect(await json(old.members(root.blobId, after!), 400)).toMatchObject({
        error: "invalid_cursor",
      });
      await expectCiphertext(old.get(root.blobId), root);
      await expectCiphertext(old.get(page.blobId), page);
      await expectCiphertext(old.get(tail.blobId, page.blobId), tail);
      expect(await json(old.get(tail.blobId), 409)).toMatchObject({ error: "invalid_object_path" });

      const rename = {
        entryId,
        mutationId: id(),
        op: "upsert",
        contentRef: saved.contentRef,
        baseRevision: 1,
        encryptedMetadata: envelope("rename"),
      };
      expect(await commit(socket, rename)).toMatchObject({ cursor: 3, results: [{ revision: 2 }] });
      const second = plan(object("manifest", 100), entryId, 2);
      const added = object("page", 68);
      const extra = object("block", 61);
      await json(owner.begin(second, "page", 2));
      const children = [child(added, "new", 1), child(page, "reuse")].sort(byId);
      expect(await json(owner.declare(second, children))).toMatchObject({
        missingIds: [added.blobId],
      });
      await json(owner.declare(second, [child(extra)], added.blobId));
      await json(owner.put(second, extra, added.blobId));
      await sealManifest(owner, second, added);
      expect(await commit(socket, mutation(second))).toMatchObject({
        cursor: 4,
        results: [{ revision: 3 }],
      });
      const current = manifestReader(peer, second.root.blobId);
      expect(await json(current.acquire(entryId, 2), 409)).toMatchObject({
        error: "invalid_reference",
      });
      await json(current.acquire(entryId, 3));
      expect(await memberPage(current.members(), [added, page].sort(byId))).toBeNull();
      expect(await json(current.members(page.blobId, after!), 400)).toMatchObject({
        error: "invalid_cursor",
      });
      expect(await json(current.get(tail.blobId, added.blobId), 409)).toMatchObject({
        error: "invalid_object_path",
      });
      expect(await json(old.get(extra.blobId, added.blobId), 409)).toMatchObject({
        error: "invalid_object_path",
      });
      await expectCiphertext(current.get(tail.blobId, page.blobId), tail);
      await expectCiphertext(current.get(extra.blobId, added.blobId), extra);
      await expectCiphertext(old.get(tail.blobId, page.blobId), tail);
      expect((await old.release()).status).toBe(204);
      expect((await old.release()).status).toBe(204);
      expect(await json(old.get(tail.blobId, page.blobId), 409)).toMatchObject({
        error: "read_expired",
      });
      expect(await json(old.acquire(entryId, 1), 409)).toMatchObject({
        error: "invalid_reference",
      });
      expect(await history(socket, entryId)).toMatchObject({
        versions: expect.arrayContaining([
          expect.objectContaining({
            sourceRevision: 2,
            encryptedMetadata: rename.encryptedMetadata,
            contentRef: saved.contentRef,
          }),
        ]),
      });
      await json(old.acquire(entryId, 2));
      await expectCiphertext(old.get(tail.blobId, page.blobId), tail);
      expect((await old.release()).status).toBe(204);
      expect((await current.release()).status).toBe(204);
      const stored = [empty.root, root, page, ...blocks, second.root, added, extra];
      expect(await socket.request("hello", { lastKnownCursor: 4 })).toMatchObject({
        cursor: 4,
        storageStatus: { storageUsedBytes: size(stored) },
      });
    },
  );

  it(
    "uploads and reuses a maximum block on a renewed socket and rejects larger ciphertext",
    { timeout: 30_000 },
    async () => {
      const { owner, peer } = await setup();
      const socket = await hello(owner);
      const limit = 8 * 1024 * 1024 + 32;
      const file = plan(object("block", limit));
      file.root.bytes[limit - 1] = 0x11;
      const { root, entryId } = file;
      expect(await json(owner.begin(file))).toMatchObject({ phase: "sealed" });
      expect(
        await socket.request("reauthenticate", { token: await owner.renewToken() }),
      ).toMatchObject({ type: "reauthenticated" });
      expect(await commit(socket, mutation(file))).toMatchObject({ results: [{ revision: 1 }] });
      await expectCiphertext(peer.direct(root.blobId, entryId, 1), root);
      const again = plan(root, entryId, 1);
      expect(await json(owner.begin(again, undefined, 0, true))).toMatchObject({ phase: "sealed" });
      expect(await commit(socket, mutation(again))).toMatchObject({
        cursor: 2,
        results: [{ revision: 2 }],
      });
      expect(await states(socket)).toMatchObject({
        entries: [{ entryId, revision: 2, rootCipherBytes: limit }],
      });
      await expectCiphertext(peer.direct(root.blobId, entryId, 2), root);
      const oversized = plan(object("block", limit + 1));
      expect((await owner.begin(oversized)).status).toBe(400);
      expect((await owner.status(oversized)).status).toBe(404);
      expect(await socket.request("hello", { lastKnownCursor: 2 })).toMatchObject({
        cursor: 2,
        storageStatus: { storageUsedBytes: limit },
      });
    },
  );
}
