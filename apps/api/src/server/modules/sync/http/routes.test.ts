import { testId } from "../../../../../test/helpers/uuid";
import { testSocketSession } from "../../../../../test/helpers/coordinator";
import { describe, expect, it, vi } from "vitest";

import { createCoordinatorApp, type CoordinatorHttpServices } from "./routes";

function unused(): never {
  throw new Error("unexpected coordinator use case call");
}

function testServices() {
  return {
    repairSyncState: unused,
    readSyncPause: unused,
    setSyncPause: unused,
    applyVaultPolicy: unused,
    purgeVault: unused,
    prepareSocketSession: unused,
    completeSocketOpen: unused,
    assertSessionAccess: unused,
  } satisfies CoordinatorHttpServices;
}

function testApp() {
  const services = testServices();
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
    ["GET", `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}`],
    ["PUT", `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`],
    ["DELETE", `/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`],
  ] as const)("returns 404 for retired internal v2 route %s %s", async (method, path) => {
    const { app } = testApp();
    const response = await app.request(path, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "not_found",
      message: "unknown sync coordinator route",
    });
  });
});
