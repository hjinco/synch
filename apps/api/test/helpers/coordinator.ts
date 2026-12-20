import { testId } from "./uuid";
import { vi } from "vitest";

import type { SocketSession } from "../../src/server/engine";
import { SyncCoordinatorApplicationError } from "../../src/server/engine/application/errors";
import { stageBlobRecord } from "../../src/server/engine/application/blobs/uploads";
import type { CoordinatorUnitOfWork } from "../../src/server/engine/application/ports/unit-of-work";
import type { SocketGateway } from "../../src/server/modules/sync";

export function testSocketSession(overrides: Partial<SocketSession> = {}): SocketSession {
  return {
    client: { type: "cli", version: "0.1.0" },
    userId: "user-1",
    vaultId: testId("vault-1"),
    localVaultId: testId("local-vault-1"),
    displayName: "User",
    sid: "sid-1",
    authExpiresAt: Number.MAX_SAFE_INTEGER,
    wantsStorageStatus: false,
    wantsPresence: false,
    presenceEntryId: null,
    presenceWatchEntryIds: [],
    ...overrides,
  };
}

export function stageBlobForTest(
  unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state">,
  blobId: string,
  sizeBytes: number,
  now: number,
  deleteAfter: number,
): { status: "staged" | "sync_paused" } {
  return unitOfWork.run((stores) => {
    const decision = stageBlobRecord(stores, blobId, sizeBytes, now, deleteAfter);
    if (decision.kind === "rejected") throw new SyncCoordinatorApplicationError(decision.code);
    return { status: decision.kind };
  });
}

export function createMockCoordinatorSocketService(
  overrides: Partial<SocketGateway> = {},
): SocketGateway {
  return {
    readSocketSession: vi.fn(() => null),
    listSocketSessions: vi.fn(() => []),
    attachSocketSession: vi.fn(),
    sendSocketMessage: vi.fn(() => true),
    sendSocketBinary: vi.fn(() => true),
    broadcastStorageStatus: vi.fn(),
    broadcastPolicyUpdated: vi.fn(),
    broadcastPresenceToWatchers: vi.fn(),
    broadcastPresenceAvailability: vi.fn(() => true),
    broadcastExcept: vi.fn(),
    closeSocket: vi.fn(),
    closeAllSockets: vi.fn(),
    ...overrides,
  };
}

export function socketServiceMock(session = testSocketSession()) {
  return createMockCoordinatorSocketService({ readSocketSession: vi.fn(() => session) });
}
