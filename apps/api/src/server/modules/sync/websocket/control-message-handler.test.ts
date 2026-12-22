import metadata from "../../../../../metadata.json";
import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMockCoordinatorSocketService,
  socketServiceMock,
  testSocketSession,
} from "../../../../../test/helpers/coordinator";
import {
  closeAllTestSqliteCoordinators,
  DEFAULT_TEST_LIMITS,
} from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { createCoordinatorApi } from "../coordinator-api";
import { CoordinatorControlMessageHandler } from "./control-message-handler";
import { parseClientControlMessage } from "./protocol";
import type { SocketGateway } from "./socket-gateway";

afterEach(() => {
  vi.useRealTimers();
  closeAllTestSqliteCoordinators();
});

async function createControlService(socket: SocketGateway) {
  const { engine, statusWriter } = await createTestEngine({ socketGateway: socket });
  const api = createCoordinatorApi(engine);
  const handler = new CoordinatorControlMessageHandler(socket, api);
  return Object.assign(api, {
    async handleSocketMessage(message: string, id = "test") {
      const parsed = parseClientControlMessage(JSON.parse(message));
      if (!parsed.success) throw new Error("Invalid test control message");
      await handler.handle(id, parsed.data);
    },
    handleSocketDisconnect: () => handler.handleDisconnect("test"),
    async activeConnections() {
      await api.flushHealthSummary();
      return statusWriter.upsert.mock.lastCall?.[0].activeLocalVaultCount;
    },
  });
}

describe("coordinator websocket control messages", () => {
  it("requests a reconnect instead of processing a frame after the authorization deadline", async () => {
    const sockets = socketServiceMock(testSocketSession({ authExpiresAt: Date.now() - 1 }));
    const service = await createControlService(sockets);
    await service.handleSocketMessage(
      JSON.stringify({
        type: "hello",
        requestId: "late",
        lastKnownCursor: 0,
        clientType: "cli",
        clientVersion: "0.1.0",
      }),
    );
    expect(sockets.closeSocket).toHaveBeenCalledWith("test", 1012, "refresh sync credentials");
    expect(sockets.sendSocketMessage).not.toHaveBeenCalled();
  });

  it.each([undefined, { type: "obsidian-plugin" as const, version: "0.7.0" }])(
    "rejects an existing session before renewal or a new hello can replace its identity: %j",
    async (client) => {
      for (const message of [
        { type: "reauthenticate", requestId: "renew", token: "new" },
        {
          type: "hello",
          requestId: "again",
          lastKnownCursor: 0,
          clientType: "cli",
          clientVersion: "0.1.0",
        },
      ]) {
        const sockets = socketServiceMock(testSocketSession({ client }));
        const service = await createControlService(sockets);
        const renew = vi.spyOn(service, "prepareRenewal");
        const hello = vi.spyOn(service, "hello");
        await service.handleSocketMessage(JSON.stringify(message));
        expect(renew).not.toHaveBeenCalled();
        expect(hello).not.toHaveBeenCalled();
        expect(sockets.closeSocket).toHaveBeenCalledWith("test", 4406, "update_required");
        expect(sockets.sendSocketMessage).not.toHaveBeenCalled();
      }
    },
  );

  it("rechecks the live release before executing a queued commit and releases its reservation", async () => {
    const sockets = socketServiceMock();
    const { engine } = await createTestEngine({ socketGateway: sockets });
    const api = createCoordinatorApi(engine);
    const handler = new CoordinatorControlMessageHandler(sockets, api);
    const run = vi.fn();
    const release = vi.fn();
    vi.spyOn(api, "queueCommit").mockReturnValue({ run, release });
    await handler.enqueue(
      "test",
      {
        type: "commit_mutations",
        requestId: "queued",
        mutations: [
          {
            op: "delete",
            mutationId: testId("mutation"),
            entryId: testId("entry"),
            baseRevision: 1,
            blobId: null,
            encryptedMetadata: "metadata",
          },
        ],
      },
      async (work) => {
        vi.mocked(sockets.readSocketSession).mockReturnValue(
          testSocketSession({
            client: { type: "obsidian-plugin", version: "0.7.0" },
          }),
        );
        await work();
      },
    );
    expect(run).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(sockets.closeSocket).toHaveBeenCalledWith("test", 4406, "update_required");
    expect(sockets.sendSocketMessage).not.toHaveBeenCalled();
  });

  it("keeps subscription changes made during verification and updates only the deadline", async () => {
    const session = testSocketSession({ ...author, authExpiresAt: Date.now() + 30_000 });
    const sockets = socketServiceMock(session);
    const service = await createControlService(sockets);
    const pending = service.handleSocketMessage(
      JSON.stringify({
        type: "reauthenticate",
        requestId: "renew",
        token: "new",
      }),
    );
    const latest = {
      ...session,
      wantsStorageStatus: true,
      wantsPresence: true,
      presenceWatchEntryIds: ["entry"],
    };
    vi.mocked(sockets.readSocketSession).mockReturnValue(latest);
    await pending;
    expect(sockets.attachSocketSession).toHaveBeenCalledWith("test", {
      ...latest,
      authExpiresAt: Math.floor(author.authExpiresAt / 1000) * 1000,
    });
    expect(sockets.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "reauthenticated",
      requestId: "renew",
      reauthenticateAfterMs: expect.any(Number),
    });
    expect(sockets.closeSocket).not.toHaveBeenCalled();
  });

  it("never revives a session that expired while verifying the new token", async () => {
    vi.useFakeTimers();
    const session = testSocketSession({ ...author, authExpiresAt: Date.now() + 1_000 });
    const sockets = socketServiceMock(session);
    const service = await createControlService(sockets);
    const pending = service.handleSocketMessage(
      JSON.stringify({
        type: "reauthenticate",
        requestId: "renew",
        token: "new",
      }),
    );
    vi.advanceTimersByTime(1_000);
    await pending;
    expect(sockets.attachSocketSession).not.toHaveBeenCalled();
    expect(sockets.closeSocket).toHaveBeenCalledWith("test", 1012, "refresh sync credentials");
  });

  it("loads subscription limits only when initializing a new vault", async () => {
    const limits = { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 50_000_000 };
    const initialLimits = { readInitialVaultLimits: vi.fn(async () => limits) };
    const { engine, sqlite } = await createTestEngine({ initialLimits });
    await sqlite.lifecycle.purgeVaultState();
    await engine.connections.prepare("token", author.vaultId);
    expect(engine.vault.storageStatus().storageLimitBytes).toBe(limits.storageLimitBytes);
    initialLimits.readInitialVaultLimits.mockRejectedValue(new Error("unexpected account read"));
    await engine.connections.prepare("token", author.vaultId);
    expect(initialLimits.readInitialVaultLimits).toHaveBeenCalledTimes(1);
  });

  it("does not broadcast cursor advancement back to the socket that committed", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);
    const commitMutations = vi.spyOn(service, "commitMutations").mockResolvedValue({
      message: {
        type: "commit_mutations_committed",
        requestId: "request-commit",
        cursor: 42,
        results: [
          {
            status: "accepted",
            mutationId: testId("mutation-1"),
            cursor: 42,
            entryId: testId("entry-1"),
            revision: 3,
          },
        ],
      },
      broadcastCursor: 42,
    });

    await service.handleSocketMessage(
      JSON.stringify({
        type: "commit_mutations",
        requestId: "request-commit",
        mutations: [
          {
            mutationId: testId("mutation-1"),
            entryId: testId("entry-1"),
            op: "delete",
            baseRevision: 2,
            blobId: null,
            encryptedMetadata: "metadata",
          },
        ],
      }),
    );

    expect(commitMutations).toHaveBeenCalledWith(
      { ...session, connectionId: "test" },
      {
        type: "commit_mutations",
        requestId: "request-commit",
        mutations: [
          {
            mutationId: testId("mutation-1"),
            entryId: testId("entry-1"),
            op: "delete",
            baseRevision: 2,
            blobId: null,
            encryptedMetadata: "metadata",
          },
        ],
      },
    );
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "commit_mutations_committed",
      requestId: "request-commit",
      cursor: 42,
      results: [
        {
          status: "accepted",
          mutationId: testId("mutation-1"),
          cursor: 42,
          entryId: testId("entry-1"),
          revision: 3,
        },
      ],
    });
    expect(socketService.broadcastExcept).toHaveBeenCalledWith("test", {
      type: "cursor_advanced",
      cursor: 42,
    });
    expect(socketService.broadcastStorageStatus).not.toHaveBeenCalled();
  });

  it("does not send a commit failure after the commit response when cursor broadcast fails", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(service, "commitMutations").mockResolvedValue({
      message: {
        type: "commit_mutations_committed",
        requestId: "request-commit",
        cursor: 42,
        results: [
          {
            status: "accepted",
            mutationId: testId("mutation-1"),
            cursor: 42,
            entryId: testId("entry-1"),
            revision: 3,
          },
        ],
      },
      broadcastCursor: 42,
    });
    vi.mocked(socketService.broadcastExcept).mockImplementation(() => {
      throw new Error("broadcast failed");
    });

    try {
      await service.handleSocketMessage(
        JSON.stringify({
          type: "commit_mutations",
          requestId: "request-commit",
          mutations: [
            {
              mutationId: testId("mutation-1"),
              entryId: testId("entry-1"),
              op: "delete",
              baseRevision: 2,
              blobId: null,
              encryptedMetadata: "metadata",
            },
          ],
        }),
      );
    } finally {
      consoleError.mockRestore();
    }

    expect(socketService.sendSocketMessage).toHaveBeenCalledTimes(1);
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "commit_mutations_committed",
      requestId: "request-commit",
      cursor: 42,
      results: [
        {
          status: "accepted",
          mutationId: testId("mutation-1"),
          cursor: 42,
          entryId: testId("entry-1"),
          revision: 3,
        },
      ],
    });
    expect(socketService.sendSocketMessage).not.toHaveBeenCalledWith(
      "test",
      expect.objectContaining({
        type: "commit_mutations_failed",
        requestId: "request-commit",
      }),
    );
  });

  it("restores entry history over the websocket control channel and broadcasts the cursor", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);
    const restoreEntryVersion = vi.spyOn(service, "restoreEntryVersion").mockResolvedValue({
      message: {
        type: "entry_version_restored",
        requestId: "request-restore",
        entryId: testId("entry-1"),
        restoredFromVersionId: testId("version-1"),
        restoredFromRevision: 1,
        cursor: 42,
        revision: 3,
      },
      broadcastCursor: 42,
    });

    await service.handleSocketMessage(
      JSON.stringify({
        type: "restore_entry_version",
        requestId: "request-restore",
        entryId: testId("entry-1"),
        versionId: testId("version-1"),
        baseRevision: 2,
        op: "upsert",
        blobId: testId("blob-1"),
        encryptedMetadata: "ciphertext",
      }),
    );

    expect(restoreEntryVersion).toHaveBeenCalledWith(
      { ...session, connectionId: "test" },
      {
        type: "restore_entry_version",
        requestId: "request-restore",
        entryId: testId("entry-1"),
        versionId: testId("version-1"),
        baseRevision: 2,
        op: "upsert",
        blobId: testId("blob-1"),
        encryptedMetadata: "ciphertext",
      },
    );
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "entry_version_restored",
      requestId: "request-restore",
      entryId: testId("entry-1"),
      restoredFromVersionId: testId("version-1"),
      restoredFromRevision: 1,
      cursor: 42,
      revision: 3,
    });
    expect(socketService.broadcastExcept).toHaveBeenCalledWith("test", {
      type: "cursor_advanced",
      cursor: 42,
    });
    expect(socketService.broadcastStorageStatus).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { clientType: "cli" },
    { clientVersion: "1.0.0" },
    { clientType: "cli", clientVersion: "invalid" },
    { clientType: "unknown", clientVersion: "1.0.0" },
  ])("rejects malformed client information in hello %j", (fields) => {
    expect(
      parseClientControlMessage({
        type: "hello",
        requestId: "hello",
        lastKnownCursor: 0,
        ...fields,
      }).success,
    ).toBe(false);
  });

  it("includes policy and storage status in the hello acknowledgement", async () => {
    const socketService = socketServiceMock();
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "hello",
        requestId: "request-hello",
        clientType: "obsidian-plugin",
        clientVersion: "0.8.0",
        lastKnownCursor: 0,
      }),
    );

    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "hello_ack",
      apiVersion: metadata.version,
      requestId: "request-hello",
      blockPutBatch: { version: 2, maxItems: 256, maxItemCipherBytes: 131072 },
      blockGetBatch: { version: 1, maxItems: 256, maxItemCipherBytes: 131072 },
      socketFiles: { maxCipherBytes: 256 * 1024 + 32, maxInFlight: 32 },
      objectLimits: {
        maxBlockCipherBytes: 8 * 1024 * 1024 + 32,
        maxBatchChildren: 256,
        maxInlineBlocks: 256,
        maxPages: 1024,
        maxBlocksPerPage: 1024,
        maxPageCipherBytes: 128 * 1024,
        maxManifestCipherBytes: 128 * 1024,
      },
      cursor: 0,
      presenceSupported: true,
      reauthenticateAfterMs: expect.any(Number),
      policy: {
        storageLimitBytes: DEFAULT_TEST_LIMITS.storageLimitBytes,
        maxFileSizeBytes: 0,
      },
      storageStatus: {
        storageUsedBytes: 0,
        storageLimitBytes: DEFAULT_TEST_LIMITS.storageLimitBytes,
      },
    });
    expect(await service.activeConnections()).toBe(1);
  });

  it("rejects a hello cursor that is ahead of the server cursor", async () => {
    const socketService = socketServiceMock();
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "hello",
        requestId: "request-hello",
        clientType: "obsidian-plugin",
        clientVersion: "0.8.0",
        lastKnownCursor: 12,
      }),
    );

    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "session_error",
      code: "cursor_ahead_of_server",
      message:
        "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
    });
    expect(await service.activeConnections()).toBe(0);
  });

  it("acknowledges heartbeat messages", async () => {
    const socketService = socketServiceMock();
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "heartbeat",
        requestId: "request-heartbeat",
      }),
    );

    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "heartbeat_ack",
      requestId: "request-heartbeat",
    });
  });

  it("detaches the current local vault over the websocket control channel", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.hello(session, 0);
    expect(await service.activeConnections()).toBe(1);
    await service.handleSocketMessage(
      JSON.stringify({
        type: "detach_local_vault",
        requestId: "request-detach",
      }),
    );

    expect(await service.activeConnections()).toBe(0);
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "local_vault_detached",
      requestId: "request-detach",
    });
  });

  it("enables storage status updates only after a socket watches them", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "watch_storage_status",
      }),
    );

    expect(socketService.attachSocketSession).toHaveBeenCalledWith("test", {
      ...session,
      wantsStorageStatus: true,
    });
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("test", {
      type: "storage_status_updated",
      storageStatus: {
        storageUsedBytes: 0,
        storageLimitBytes: DEFAULT_TEST_LIMITS.storageLimitBytes,
      },
    });
  });

  it("disables storage status updates when a socket stops watching them", async () => {
    const session = testSocketSession({ wantsStorageStatus: true });
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "unwatch_storage_status",
      }),
    );

    expect(socketService.attachSocketSession).toHaveBeenCalledWith("test", {
      ...session,
      wantsStorageStatus: false,
    });
    expect(socketService.sendSocketMessage).not.toHaveBeenCalled();
  });

  it("enables presence updates only after a socket watches them", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "watch_presence",
        entryIds: [testId("entry-1"), testId("entry-2")],
      }),
    );

    expect(socketService.attachSocketSession).toHaveBeenCalledWith("test", {
      ...session,
      presenceWatchEntryIds: [testId("entry-1"), testId("entry-2")],
      wantsPresence: true,
    });
  });

  it("replays only matching presence payloads after a watcher publishes its entry", async () => {
    const session = testSocketSession({ wantsPresence: true });
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(1, 2),
      }),
      "peer",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "watch_presence",
        entryIds: [testId("entry-1")],
      }),
      "watcher",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-2"),
        selection: presenceSelection(3, 4),
      }),
      "other",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(5, 6),
      }),
      "watcher",
    );

    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("watcher", {
      type: "presence_updated",
      presenceId: "peer",
      entryId: testId("entry-1"),
      userId: "user-1",
      displayName: "User",
      selection: presenceSelection(1, 2),
    });
    expect(socketService.sendSocketMessage).not.toHaveBeenCalledWith("watcher", {
      type: "presence_updated",
      presenceId: "other",
      entryId: testId("entry-2"),
      userId: "user-1",
      displayName: "User",
      selection: presenceSelection(3, 4),
    });
  });

  it("replays existing payloads for every newly watched entry", async () => {
    const sessions = {
      peer: testSocketSession({
        userId: "ada",
        localVaultId: testId("phone"),
        wantsPresence: true,
      }),
      watcher: testSocketSession({
        userId: "bob",
        localVaultId: testId("laptop"),
        wantsPresence: true,
      }),
    };
    const socketService = createMockCoordinatorSocketService({
      readSocketSession: vi.fn(
        (connectionId: string) => sessions[connectionId as keyof typeof sessions] ?? null,
      ),
    });
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-2"),
        selection: presenceSelection(1, 2),
      }),
      "peer",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "watch_presence",
        entryIds: [testId("entry-1"), testId("entry-2")],
      }),
      "watcher",
    );

    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("watcher", {
      type: "presence_updated",
      presenceId: "peer",
      entryId: testId("entry-2"),
      userId: "ada",
      displayName: "User",
      selection: presenceSelection(1, 2),
    });
  });

  it("stamps presence updates with the sender socket session identity", async () => {
    const sessions: Record<string, ReturnType<typeof testSocketSession>> = {
      peer: testSocketSession({
        userId: "ada",
        localVaultId: testId("phone"),
        displayName: "Ada",
        wantsPresence: true,
      }),
      watcher: testSocketSession({
        userId: "bob",
        localVaultId: testId("laptop"),
        wantsPresence: true,
      }),
    };
    const socketService = createMockCoordinatorSocketService({
      readSocketSession: vi.fn((connectionId: string) => sessions[connectionId] ?? null),
    });
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(1, 2),
      }),
      "peer",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "watch_presence",
        entryIds: [testId("entry-1")],
      }),
      "watcher",
    );
    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(3, 4),
      }),
      "watcher",
    );

    expect(socketService.broadcastPresenceToWatchers).toHaveBeenCalledWith(
      testId("entry-1"),
      "peer",
      {
        type: "presence_updated",
        presenceId: "peer",
        entryId: testId("entry-1"),
        userId: "ada",
        displayName: "Ada",
        selection: presenceSelection(1, 2),
      },
    );
    expect(socketService.sendSocketMessage).toHaveBeenCalledWith("watcher", {
      type: "presence_updated",
      presenceId: "peer",
      entryId: testId("entry-1"),
      userId: "ada",
      displayName: "Ada",
      selection: presenceSelection(1, 2),
    });
  });

  it("broadcasts presence updates only to watchers", async () => {
    const session = testSocketSession({ wantsPresence: true });
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(1, 2),
      }),
    );

    expect(socketService.broadcastPresenceToWatchers).toHaveBeenCalledWith(
      testId("entry-1"),
      "test",
      {
        type: "presence_updated",
        presenceId: "test",
        entryId: testId("entry-1"),
        userId: "user-1",
        displayName: "User",
        selection: presenceSelection(1, 2),
      },
    );
  });

  it("broadcasts a clear when a client clears its presence", async () => {
    const session = testSocketSession({ wantsPresence: true });
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(1, 2),
      }),
    );
    await service.handleSocketMessage(JSON.stringify({ type: "presence_clear" }));

    expect(socketService.broadcastPresenceToWatchers).toHaveBeenCalledWith(
      testId("entry-1"),
      "test",
      {
        type: "presence_cleared",
        presenceId: "test",
      },
    );
  });

  it("clears presence when a socket disconnects after publishing", async () => {
    const session = testSocketSession({ wantsPresence: true });
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    await service.handleSocketMessage(
      JSON.stringify({
        type: "presence_update",
        entryId: testId("entry-1"),
        selection: presenceSelection(1, 2),
      }),
    );
    service.handleSocketDisconnect();

    expect(socketService.broadcastPresenceToWatchers).toHaveBeenCalledWith(
      testId("entry-1"),
      "test",
      {
        type: "presence_cleared",
        presenceId: "test",
      },
    );
  });

  it("does not broadcast a presence clear when the socket never published", async () => {
    const session = testSocketSession();
    const socketService = socketServiceMock(session);
    const service = await createControlService(socketService);

    service.handleSocketDisconnect();

    expect(socketService.broadcastPresenceToWatchers).not.toHaveBeenCalled();
  });

  it("broadcasts the charged bytes and the reclaimed bytes for an unlimited vault", async () => {
    vi.useFakeTimers();
    const socket = socketServiceMock();
    const { engine, reserveV3 } = await createTestEngine({
      socketGateway: socket,
      blobGracePeriodMs: 1,
    });
    const service = createCoordinatorApi(engine);
    await service.applyVaultPolicy(author.vaultId, {
      ...DEFAULT_TEST_LIMITS,
      storageLimitBytes: 0,
    });
    expect(socket.broadcastPolicyUpdated).toHaveBeenCalledWith({
      policy: { storageLimitBytes: 0 },
      storageStatus: { storageUsedBytes: 0, storageLimitBytes: 0 },
    });
    const created = await reserveV3(testId("unlimited"), 1_000_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.broadcastStorageStatus).toHaveBeenLastCalledWith({
      storageStatus: { storageUsedBytes: 1_000_000, storageLimitBytes: 0 },
    });
    await engine.uploads.cancel(author, created.transferId);
    await vi.advanceTimersByTimeAsync(1_000);
    await service.runGc(author.vaultId);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.broadcastStorageStatus).toHaveBeenLastCalledWith({
      storageStatus: { storageUsedBytes: 0, storageLimitBytes: 0 },
    });
  });

  it("reports a successful history purge even when the object store needs a retry", async () => {
    const session = testSocketSession();
    const { engine, upload, objects, blobStorage } = await createTestEngine();
    const service = createCoordinatorApi(engine);
    await upload(testId("blob"), 10);
    await engine.entries.commit(session, {
      mutations: [
        {
          entryId: testId("entry"),
          mutationId: testId("m1"),
          baseRevision: 0,
          op: "upsert",
          blobId: testId("blob"),
          encryptedMetadata: "meta",
        },
        {
          entryId: testId("entry"),
          mutationId: testId("m2"),
          baseRevision: 1,
          op: "delete",
          blobId: null,
          encryptedMetadata: "deleted",
        },
      ],
    });
    blobStorage.deleteMany.mockRejectedValueOnce(new Error("object store unavailable"));
    await expect(
      service.purgeDeletedEntries(session, {
        type: "purge_deleted_entries",
        requestId: "purge",
        entries: [{ entryId: testId("entry"), revision: 2 }],
      }),
    ).resolves.toEqual({
      message: {
        type: "deleted_entries_purged",
        requestId: "purge",
        results: [{ entryId: testId("entry"), status: "accepted" }],
      },
    });
    expect(blobStorage.deleteMany).not.toHaveBeenCalled();
    await expect(service.runGc(session.vaultId)).rejects.toThrow("object store unavailable");
    expect(objects.size).toBe(1);
    await service.runGc(session.vaultId);
    expect(objects.size).toBe(0);
  });

  it("ignores socket close callbacks and late alarms after purging a vault", async () => {
    const socket = socketServiceMock();
    const { engine, sqlite, upload, objects } = await createTestEngine({ socketGateway: socket });
    const service = createCoordinatorApi(engine);
    await upload(testId("orphan"), 100);
    let closing: Promise<void> | undefined;
    vi.mocked(socket.closeAllSockets).mockImplementation(() => {
      closing = service.handleSocketClose();
    });
    await service.purgeVault(author.vaultId);
    await closing;
    expect(socket.closeAllSockets).toHaveBeenCalledWith(4403, "vault deleted");
    expect(objects.size).toBe(0);
    expect(sqlite.cursorStore.readVaultId()).toBeNull();
    sqlite.sqlite.close();
    await service.handleSocketClose();
    await service.handleAlarm();
  });
});

function presenceSelection(line: number, ch: number) {
  return {
    anchor: { line, ch },
    head: { line, ch },
  };
}
