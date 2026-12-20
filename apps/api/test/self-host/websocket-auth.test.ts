import { existsSync, rmSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "../../src/server/modules/sync";
import { testId } from "../helpers/uuid";
import {
  bootServer,
  connectSocket,
  decodeMessage,
  nextMessage,
  sendHello,
  signUpAndCreateVault,
} from "./harness";

describe("self-hosted Bun runtime: WebSocket upgrade authentication", () => {
  it("never echoes credentials even when the first offered protocol contains the token", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("protocol-order"));
    const auth = SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX + token;
    for (const offered of [[auth, SYNC_WEBSOCKET_PROTOCOL], [auth]]) {
      const headers = await new Promise<import("node:http").IncomingHttpHeaders>(
        (resolve, reject) => {
          const req = request(`${baseUrl}/v1/vaults/${vaultId}/socket`, {
            headers: {
              connection: "Upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
              "sec-websocket-protocol": offered.join(", "),
            },
          });
          req.on("upgrade", (response, socket) => {
            socket.destroy();
            resolve(response.headers);
          });
          req.on("response", (response) => {
            response.resume();
            reject(new Error(`unexpected HTTP status ${response.statusCode}`));
          });
          req.on("error", reject);
          req.end();
        },
      );
      expect(headers["sec-websocket-protocol"]).toBe(offered[1]);
      expect(JSON.stringify(headers)).not.toContain(token);
    }
  });

  it("sends a restart close and drains disconnect work before releasing the database", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("shutdown"));
    const socket = await connectSocket(baseUrl, vaultId, token);
    await sendHello(socket, "before-shutdown");
    const { services } = runtime.coordinatorNamespace.getOrCreateRuntime(vaultId);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = services.handleSocketClose;
    vi.spyOn(services, "handleSocketClose").mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return original();
    });
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    const stopped = vi.fn();
    const stopping = server.close().then(stopped);
    try {
      expect(await closed).toBe(1012);
      await started.promise;
      expect(stopped).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await stopping;
    }
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("does not create vault SQLite databases on disk for rejected WebSocket upgrades", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("legit-device"));
    const phantomVaultId = testId("phantom-vault");
    const mismatchVaultId = testId("mismatch-vault");

    await expect(connectSocket(baseUrl, "not-a-uuid", token)).rejects.toThrow(
      "Unexpected server response: 400",
    );
    await expect(connectSocket(baseUrl, phantomVaultId, "forged-token")).rejects.toThrow(
      "Unexpected server response: 401",
    );
    await expect(connectSocket(baseUrl, mismatchVaultId, token)).rejects.toThrow(
      "Unexpected server response: 403",
    );

    expect(existsSync(path.join(dataDir, "vaults", "not-a-uuid.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "vaults", `${phantomVaultId}.sqlite`))).toBe(false);
    expect(existsSync(path.join(dataDir, "vaults", `${mismatchVaultId}.sqlite`))).toBe(false);

    const socket = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => socket.terminate());
    await sendHello(socket, "valid-hello");
    expect(existsSync(path.join(dataDir, "vaults", `${vaultId}.sqlite`))).toBe(true);
  });

  it("requires a supported client release before acknowledging a Bun sync socket", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("release-device"));
    const supported = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => supported.terminate());
    const reply = nextMessage(supported);
    const hello = { type: "hello", requestId: "hello", lastKnownCursor: 0 };
    supported.send(
      JSON.stringify({ ...hello, clientType: "obsidian-plugin", clientVersion: "0.8.0" }),
    );
    expect(await reply).toMatchObject({ type: "hello_ack", requestId: "hello" });
    supported.close();

    for (const client of [
      {},
      { clientType: "obsidian-plugin" },
      { clientType: "obsidian-plugin", clientVersion: "0.7.0" },
    ]) {
      const socket = await connectSocket(baseUrl, vaultId, token);
      onTestFinished(() => socket.terminate());
      const messages: unknown[] = [];
      socket.on("message", (message) => messages.push(decodeMessage(message)));
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
      );
      socket.send(JSON.stringify({ ...hello, ...client }));
      expect(await closed).toEqual({ code: 4406, reason: "update_required" });
      expect(messages).toEqual(
        "clientType" in client
          ? []
          : [expect.objectContaining({ type: "session_error", code: "sync_paused" })],
      );
    }
  });

  it("rejects WebSocket reconnects to a paused vault with 503", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pause-device"));
    const socket = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => socket.terminate());

    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    const coordinator = runtime.coordinatorNamespace.getByName(vaultId);
    const paused = await coordinator.fetch(
      new Request(`http://internal/internal/v1/vaults/${vaultId}/sync-pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "test" }),
      }),
    );
    expect(paused.status).toBe(200);
    expect(await closed).toBe(1013);
    await expect(connectSocket(baseUrl, vaultId, token)).rejects.toThrow(
      "Unexpected server response: 503",
    );
  });
});
