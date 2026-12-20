import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { JoseSyncTokenCodec } from "../../../src/server/modules/sync";
import { apiRequest, issueSyncToken, signUpAndCreateVault } from "../../helpers/api";
import { testId } from "../../helpers/uuid";

it("keeps a renewed socket through its original alarm and expires it at the signed deadline", async () => {
  const { sessionCookie, vaultId } = await signUpAndCreateVault();
  const { token } = await issueSyncToken(sessionCookie, vaultId, testId("extend"));
  const codec = new JoseSyncTokenCodec(env.SYNC_TOKEN_SECRET);
  const claims = await codec.verifySyncToken(token);
  const short = await codec.signSyncToken({ ...claims, socketExp: claims.exp });
  const response = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `synch.v1, synch.auth.${short}` },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  try {
    const hello = new Promise<MessageEvent>((resolve) =>
      socket.addEventListener("message", resolve, { once: true }),
    );
    socket.send(
      JSON.stringify({
        type: "hello",
        requestId: "hello",
        lastKnownCursor: 0,
        clientType: "cli",
        clientVersion: "99.0.0",
      }),
    );
    expect(JSON.parse(String((await hello).data))).toMatchObject({ type: "hello_ack" });
    const renew = async (credential: string) => {
      const ack = new Promise<unknown>((resolve) =>
        socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
          once: true,
        }),
      );
      socket.send(
        JSON.stringify({ type: "reauthenticate", token: credential, requestId: "renew" }),
      );
      expect(await ack).toMatchObject({
        type: "reauthenticated",
        reauthenticateAfterMs: expect.any(Number),
      });
    };
    await renew(token);
    await renew(short);
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
    );
    await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (instance, state) => {
      expect(state.getWebSockets()[0].deserializeAttachment()).toMatchObject({
        client: { type: "cli", version: "99.0.0" },
      });
      const deadline = () =>
        state.storage.sql
          .exec<{ due_at: number }>(
            "SELECT due_at FROM maintenance_jobs WHERE key = 'socket_expiry'",
          )
          .one().due_at;
      expect(deadline()).toBe(claims.exp * 1000);
      const clock = vi.spyOn(Date, "now").mockReturnValue(deadline());
      try {
        await instance.alarm();
        expect(deadline()).toBe(claims.socketExp * 1000);
        clock.mockReturnValue(deadline());
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await closed).toBe(1012);
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close();
  }
});

it("expires idle hibernatable sockets through the persisted deadline", async () => {
  const { sessionCookie, vaultId } = await signUpAndCreateVault();
  const { token } = await issueSyncToken(sessionCookie, vaultId, testId("idle"));
  const response = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `synch.v1, synch.auth.${token}` },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  try {
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
    );
    await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (instance, state) => {
      const { due_at } = state.storage.sql
        .exec<{ due_at: number }>("SELECT due_at FROM maintenance_jobs WHERE key = 'socket_expiry'")
        .one();
      expect(due_at).toBeGreaterThan(Date.now());
      expect(due_at).toBeLessThanOrEqual(Date.now() + 900_000);
      const clock = vi.spyOn(Date, "now").mockReturnValue(due_at);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await closed).toBe(1012);
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close();
  }
});
