import { testId } from "../../helpers/uuid";
import { describe, expect, it } from "vitest";
import type { ClientControlMessage } from "../../../src/server/modules/sync/websocket/requests";
import { apiRequest, issueSyncToken, signUpAndCreateVault } from "../../helpers/api";

async function sendControlMessage(
  socket: WebSocket,
  request: ClientControlMessage,
): Promise<unknown> {
  const reply = new Promise<MessageEvent>((resolve) => {
    socket.addEventListener("message", resolve, { once: true });
  });
  socket.send(JSON.stringify(request));
  return JSON.parse(String((await reply).data));
}

async function withVaultSocket(
  run: (connection: { socket: WebSocket; vaultId: string; token: string }) => Promise<void>,
) {
  const { vaultId, sessionCookie } = await signUpAndCreateVault();
  const { token } = await issueSyncToken(sessionCookie, vaultId, testId("entry-listing-device"));
  const response = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
    headers: { authorization: `Bearer ${token}`, upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("Expected a WebSocket upgrade");

  socket.accept();
  try {
    expect(
      await sendControlMessage(socket, {
        type: "hello",
        requestId: "hello",
        lastKnownCursor: 0,
        clientType: "cli",
        clientVersion: "0.1.0",
      }),
    ).toMatchObject({ type: "hello_ack" });
    await run({ socket, vaultId, token });
  } finally {
    socket.close();
  }
}

async function saveEntry(
  connection: { socket: WebSocket; vaultId: string; token: string },
  entryId: string,
  baseRevision = 0,
) {
  const { socket, vaultId, token } = connection;
  const revision = baseRevision + 1;
  const blobId = testId(`${entryId}-blob-${revision}`);
  const encryptedMetadata = `metadata-${entryId}-${revision}`;
  const body = new TextEncoder().encode(`ciphertext-${entryId}-${revision}`);
  const uploaded = await apiRequest(`/v1/vaults/${vaultId}/blobs/${blobId}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "x-blob-size": String(body.byteLength),
    },
    body,
  });
  expect(uploaded.status).toBe(201);

  const reply = await sendControlMessage(socket, {
    type: "commit_mutations",
    requestId: `commit-${entryId}-${revision}`,
    mutations: [
      {
        entryId,
        mutationId: testId(`mutation-${entryId}-${revision}`),
        op: "upsert",
        baseRevision,
        blobId,
        encryptedMetadata,
      },
    ],
  });
  expect(reply).toMatchObject({
    type: "commit_mutations_committed",
    results: [{ status: "accepted", entryId, revision }],
  });
  return { entryId, revision, blobId, encryptedMetadata, blobSize: body.byteLength };
}

describe("WebSocket entry listing", () => {
  it("publishes only the entries within the UTF-8 metadata limit", async () => {
    await withVaultSocket(async ({ socket }) => {
      const exact = "한".repeat(2730) + "ab";
      const mutations = [exact + "c", exact].map((encryptedMetadata, i) => ({
        entryId: testId("entry-" + i),
        mutationId: testId("mutation-" + i),
        op: "delete" as const,
        baseRevision: 0,
        blobId: null,
        encryptedMetadata,
      }));
      expect(
        await sendControlMessage(socket, {
          type: "commit_mutations",
          requestId: "batch",
          mutations,
        }),
      ).toMatchObject({
        type: "commit_mutations_committed",
        results: [{ status: "rejected", code: "metadata_too_large" }, { status: "accepted" }],
      });
      expect(
        await sendControlMessage(socket, {
          type: "list_entry_states",
          requestId: "list",
          sinceCursor: 0,
          targetCursor: null,
          after: null,
          limit: 500,
        }),
      ).toMatchObject({
        targetCursor: 1,
        entries: [{ entryId: mutations[1].entryId, encryptedMetadata: exact }],
      });
    });
  });

  it("returns a page of persisted entry-state deltas", async () => {
    await withVaultSocket(async (connection) => {
      await saveEntry(connection, testId("earlier-entry"));
      const later = await saveEntry(connection, testId("later-entry"));

      const reply = await sendControlMessage(connection.socket, {
        type: "list_entry_states",
        requestId: "entry-delta",
        sinceCursor: 1,
        targetCursor: null,
        after: null,
        limit: 10,
      });

      expect(reply).not.toHaveProperty("totalEntries");
      expect(reply).toMatchObject({
        type: "entry_states_listed",
        requestId: "entry-delta",
        targetCursor: 2,
        hasMore: false,
        nextAfter: null,
        entries: [{ ...later, deleted: false, updatedSeq: 2 }],
      });
    });
  });

  it("returns only the entry requested for targeted recovery", async () => {
    await withVaultSocket(async (connection) => {
      await saveEntry(connection, testId("unrequested-entry"));
      const requested = await saveEntry(connection, testId("requested-entry"));

      const reply = await sendControlMessage(connection.socket, {
        type: "list_entry_states",
        requestId: "recovery",
        sinceCursor: 0,
        targetCursor: null,
        after: null,
        limit: 10,
        entryIds: [requested.entryId, testId("missing-entry")],
      });

      expect(reply).not.toHaveProperty("totalEntries");
      expect(reply).toMatchObject({
        type: "entry_states_listed",
        requestId: "recovery",
        hasMore: false,
        entries: [requested],
      });
    });
  });

  it("returns a cursor error to the requesting WebSocket", async () => {
    await withVaultSocket(async ({ socket }) => {
      const reply = await sendControlMessage(socket, {
        type: "list_entry_states",
        requestId: "invalid-cursor",
        sinceCursor: 1,
        targetCursor: null,
        after: null,
        limit: 10,
      });

      expect(reply).toMatchObject({
        type: "entry_states_list_failed",
        requestId: "invalid-cursor",
        code: "cursor_ahead_of_server",
      });
    });
  });

  it("returns persisted entry versions", async () => {
    await withVaultSocket(async (connection) => {
      await saveEntry(connection, testId("entry-with-history"));
      const current = await saveEntry(connection, testId("entry-with-history"), 1);

      const reply = await sendControlMessage(connection.socket, {
        type: "list_entry_versions",
        requestId: "entry-history",
        entryId: current.entryId,
        before: null,
        limit: 10,
      });

      expect(reply).toMatchObject({
        type: "entry_versions_listed",
        requestId: "entry-history",
        entryId: current.entryId,
        hasMore: false,
        nextBefore: null,
        versions: [
          {
            versionId: expect.any(String),
            sourceRevision: current.revision,
            op: "upsert",
            blobId: current.blobId,
            encryptedMetadata: current.encryptedMetadata,
            reason: "auto",
          },
        ],
      });
    });
  });
});
