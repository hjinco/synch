import { testId } from "../../../../../test/helpers/uuid";
import { testSocketSession } from "../../../../../test/helpers/coordinator";
import { describe, expect, it, vi } from "vitest";

import { VaultAccessError } from "../../../engine";
import { SyncAccessApplicationError } from "../access/errors";
import { BLOB_SIZE_HEADER } from "../../../platform/http/blob-size";
import { createCoordinatorApp, type CoordinatorHttpServices } from "./routes";

function unused(): never {
  throw new Error("unexpected coordinator use case call");
}

function testServices(error = new Error("unexpected blob operation")) {
  return {
    repairSyncState: unused,
    readSyncPause: unused,
    setSyncPause: unused,
    stageBlob: vi.fn(async () => {
      throw error;
    }),
    abortStagedBlob: unused,
    canReadBlob: vi.fn(async () => {
      throw error;
    }),
    applyVaultPolicy: unused,
    purgeVault: unused,
    prepareSocketSession: unused,
    completeSocketOpen: unused,
    assertSessionAccess: unused,
  } satisfies CoordinatorHttpServices;
}

function testApp(error?: Error) {
  const services = testServices(error);
  return {
    app: createCoordinatorApp({ services, socketHandshake: null }),
    services,
  };
}

describe("coordinator HTTP routes", () => {
  it.each([true, false])(
    "rejects HTTP socket requests when upgrades are native (upgrade header %s)",
    async (upgrade) => {
      const { app } = testApp();
      const response = await app.request(`/v1/vaults/${testId("vault-1")}/socket`, {
        headers: upgrade ? { upgrade: "websocket" } : {},
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "bad_request",
        message: "expected websocket upgrade",
      });
    },
  );

  it("checks access before delegating a coordinator upgrade to its handshake adapter", async () => {
    const session = testSocketSession();
    const prepareSocketSession = vi.fn(async () => session);
    const assertSessionAccess = vi.fn();
    const completeSocketOpen = vi.fn(async () => {});
    const app = createCoordinatorApp({
      services: {
        ...testServices(),
        prepareSocketSession,
        assertSessionAccess,
        completeSocketOpen,
      },
      socketHandshake: {
        async openSocket(_request, accepted, onOpen) {
          expect(accepted).toBe(session);
          expect(assertSessionAccess).toHaveBeenCalledWith(session);
          expect(completeSocketOpen).not.toHaveBeenCalled();
          await onOpen();
          return new Response(null, { status: 204 });
        },
      },
    });
    const response = await app.request(`/v1/vaults/${session.vaultId}/socket`, {
      headers: { upgrade: "websocket", authorization: "Bearer token" },
    });
    expect(response.status).toBe(204);
    expect(prepareSocketSession).toHaveBeenCalledWith("token", session.vaultId);
    expect(completeSocketOpen).toHaveBeenCalledWith(session);
  });

  it.each([
    [new VaultAccessError(403, "vault_access_denied", "revoked"), 403, "forbidden"],
    [new VaultAccessError(403, "sharing_suspended", "disabled"), 403, "forbidden"],
    [new VaultAccessError(503, "sync_paused", "repair"), 503, "sync_paused"],
  ] as const)(
    "preserves the HTTP error when access changes during a wait (%s)",
    async (error, status, code) => {
      const { app, services } = testApp(error);
      const response = await app.request(
        `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}`,
        {
          headers: { authorization: "Bearer token" },
        },
      );

      expect(services.canReadBlob).toHaveBeenCalledWith(
        testId("vault-1"),
        testId("blob-1"),
        "token",
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ error: code });
    },
  );

  it("maps a missing sync token on blob stage to 401 unauthorized", async () => {
    const { app, services } = testApp(new SyncAccessApplicationError("missing_token"));
    const response = await app.request(
      `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`,
      {
        method: "PUT",
        headers: { [BLOB_SIZE_HEADER]: "42" },
      },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "unauthorized" });
    expect(services.stageBlob).toHaveBeenCalledWith(null, testId("vault-1"), testId("blob-1"), 42);
  });

  it("maps a vault mismatch on blob stage to 403 forbidden", async () => {
    const { app } = testApp(new SyncAccessApplicationError("vault_mismatch"));
    const response = await app.request(
      `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`,
      {
        method: "PUT",
        headers: { [BLOB_SIZE_HEADER]: "42" },
      },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "forbidden" });
  });
});
