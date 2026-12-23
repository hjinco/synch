import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { apiRequest, issueSyncToken, jsonRequest, signUpAndCreateVault } from "../../helpers/api";
import { createAuthorizedSyncSession } from "./helpers";

describe("sync durable object route integration", () => {
  it("auto-responds to the fixed heartbeat and still handles legacy request IDs", async () => {
    const { primary, stub, token } = await createAuthorizedSyncSession(testId("heartbeat-device"));
    const response = await apiRequest(`/v1/vaults/${primary.vaultId}/socket`, {
      headers: { authorization: `Bearer ${token.token}`, upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    try {
      for (const requestId of ["sync-request-2", "heartbeat"]) {
        const reply = new Promise<MessageEvent>((resolve) => {
          socket.addEventListener("message", resolve, { once: true });
        });
        socket.send(JSON.stringify({ type: "heartbeat", requestId }));
        expect(JSON.parse(String((await reply).data))).toEqual({
          type: "heartbeat_ack",
          requestId,
        });
        // Both paths return the same JSON. Only the runtime stamps automatic replies.
        const autoResponded = await runInDurableObject(stub, async (_instance, state) => {
          const [server] = state.getWebSockets();
          return state.getWebSocketAutoResponseTimestamp(server) !== null;
        });
        expect(autoResponded).toBe(requestId === "heartbeat");
      }
    } finally {
      socket.close();
    }
  });

  it("trims vault names and sync token identifiers", async () => {
    const vault = await signUpAndCreateVault(" Notes ");
    expect(vault.vaultName).toBe("Notes");

    const token = await issueSyncToken(
      vault.sessionCookie,
      ` ${vault.vaultId} `,
      ` ${testId("device")} `,
    );
    expect(token.vaultId).toBe(vault.vaultId);
    expect(token.localVaultId).toBe(testId("device"));
  });

  it("rejects an invalid local vault ID before issuing a token", async () => {
    const vault = await signUpAndCreateVault();
    const result = await apiRequest("/v1/sync/token", {
      method: "POST",
      headers: { cookie: vault.sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ vaultId: vault.vaultId, localVaultId: "not-a-uuid" }),
    });
    expect(result.status).toBe(400);
  });

  it("rejects a sync token that targets a different vault", async () => {
    const primary = await signUpAndCreateVault();
    const secondary = await signUpAndCreateVault();
    const secondaryToken = await issueSyncToken(
      secondary.sessionCookie,
      secondary.vaultId,
      testId("local-vault-secondary"),
    );

    const denied = await jsonRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/socket`, {
      headers: {
        authorization: `Bearer ${secondaryToken.token}`,
      },
    });

    expect(denied.response.status).toBe(403);
  });

  it("does not expose sync coordinator control APIs over HTTP", async () => {
    const primary = await signUpAndCreateVault();
    const token = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("local-vault-a"),
    );

    const changes = await jsonRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/changes?since=0`,
      {
        headers: {
          authorization: `Bearer ${token.token}`,
        },
      },
    );
    expect(changes.response.status).toBe(404);

    const ack = await jsonRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/cursor/ack`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ cursor: 0 }),
    });
    expect(ack.response.status).toBe(404);

    const history = await jsonRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/entries/entry-1/history`,
      {
        headers: {
          authorization: `Bearer ${token.token}`,
        },
      },
    );
    expect(history.response.status).toBe(404);

    const restore = await jsonRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/entries/entry-1/restore`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ versionId: testId("version-1") }),
      },
    );
    expect(restore.response.status).toBe(404);
  });
});
