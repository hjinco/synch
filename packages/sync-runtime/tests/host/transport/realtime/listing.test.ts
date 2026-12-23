import { expect } from "bun:test";
import { it } from "../../../support/memory/store-test";
import { encryptTestMetadata, syncedEntry, testFile } from "../../../support/fixtures/sync";
import { waitForSentMessage, wireRuntime } from "../../../support/remote/socket";

it("routes reversed history replies on the live socket and keeps vault paths off the wire", async ({
  store,
}) => {
  const { runtime, sockets } = await wireRuntime(store);
  for (const name of ["a", "b"]) {
    await store.upsertEntry(syncedEntry({ ...testFile(name), revision: 3, hash: "hash" }));
  }
  await runtime.startAutoSync();
  const pages = ["a", "b"].map((name) =>
    runtime.listEntryVersionsForPath(testFile(name).path, null, 1),
  );
  const socket = sockets[0]!;
  await waitForSentMessage(socket, 2);
  const requests = [socket.sentMessageAt(1), socket.sentMessageAt(2)];
  expect(new Set(requests.map((r) => r.requestId)).size).toBe(2);
  for (const request of requests.reverse()) {
    expect(request).toEqual({
      type: "list_entry_versions",
      entryId: expect.stringMatching(/^entry-[ab]$/),
      before: null,
      limit: 1,
      requestId: expect.any(String),
    });
    socket.emitMessage({
      type: "entry_versions_listed",
      requestId: request.requestId,
      entryId: request.entryId,
      versions: [],
      hasMore: false,
      nextBefore: null,
      extra: true,
    });
  }
  expect(await Promise.all(pages)).toMatchObject([
    { path: "Folder/a.md" },
    { path: "Folder/b.md" },
  ]);
  expect(sockets).toHaveLength(1);
});

it("opens and closes an isolated socket for deleted history", async ({ store }) => {
  const { runtime, sockets } = await wireRuntime(store);
  const before = { deletedAt: 10, entryId: "older" };
  const entry = { entryId: "deleted", revision: 3, deletedAt: 9 };
  const nextBefore = { deletedAt: entry.deletedAt, entryId: entry.entryId };
  const path = "Folder/deleted.md";
  const encryptedMetadata = await encryptTestMetadata({
    entryId: entry.entryId,
    revision: entry.revision,
    op: "delete",
    blobId: null,
    path,
    hash: null,
  });
  const page = runtime.listDeletedEntries(before, 25);
  await expect.poll(() => sockets[0]?.sent.length).toBe(2);
  const socket = sockets[0]!;
  const request = socket.sentMessageAt(1);
  expect(request).toMatchObject({ type: "list_deleted_entries", before, limit: 25 });
  socket.emitMessage({
    type: "deleted_entries_listed",
    requestId: request.requestId,
    entries: [{ ...entry, encryptedMetadata }],
    hasMore: true,
    nextBefore,
  });
  await expect(page).resolves.toEqual({ entries: [{ ...entry, path }], hasMore: true, nextBefore });
  expect(socket.closed).toBe(true);
  runtime.notifyLocalChange();
  expect(runtime.hasInFlightSyncWork()).toBe(false);
});

it("pulls a delta page over the live socket", async ({ store }) => {
  const { runtime, sockets } = await wireRuntime(store);
  await runtime.startAutoSync();
  const socket = sockets[0]!;
  socket.emitMessage({ type: "cursor_advanced", cursor: 10 });
  const pull = runtime.drain();
  await expect.poll(() => socket.sent.length).toBe(2);
  const request = socket.sentMessageAt(1);
  expect(request).toMatchObject({ type: "list_entry_states", sinceCursor: 0 });
  socket.emitMessage({
    type: "entry_states_listed",
    requestId: request.requestId,
    targetCursor: 10,
    entries: [],
    hasMore: false,
    nextAfter: null,
  });
  await pull;
  expect(socket.sent).toHaveLength(2);
  expect(await store.getCursor()).toBe(10);
});

it("rejects an overflowing blob size before advancing the cursor", async ({ store }) => {
  const errors: unknown[] = [];
  const { runtime, sockets } = await wireRuntime(store, {
    onSyncError: (error) => {
      errors.push(error);
    },
  });
  await runtime.startAutoSync();
  const socket = sockets[0]!;
  socket.emitMessage({ type: "cursor_advanced", cursor: 10 });
  const pull = runtime.drain();
  await waitForSentMessage(socket, 1);
  const { requestId } = socket.sentMessageAt(1);
  // JSON.stringify would replace Infinity with null.
  socket.emit("message", {
    data: `{"type":"entry_states_listed","requestId":${JSON.stringify(requestId)},"targetCursor":10,"entries":[{"entryId":"bad","blobSize":1e400}],"hasMore":false,"nextAfter":null}`,
  });
  await pull;
  expect(errors).toContainEqual(
    expect.objectContaining({ message: expect.stringContaining("invalid blob size") }),
  );
  expect(await store.getCursor()).toBe(0);
});
