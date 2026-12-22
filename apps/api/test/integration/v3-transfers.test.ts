import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { CoordinatorSocketService } from "../../src/deploy/runtimes/cloudflare/durable-object-service";
import { R2BlobObjectStorage } from "../../src/deploy/runtimes/cloudflare/r2-object-storage";
import { encodeId } from "../../src/server/db/do/uuid";
import {
  apiRequest,
  initializeCoordinatorState,
  issueSyncToken,
  signUpAccount,
  signUpAndCreateVault,
} from "../helpers/api";
import { clientOperation, plus } from "../helpers/cloudflare-sharing";
import { decodeDownload } from "../helpers/v3-binary";
import { integrationChecks } from "../helpers/v3-integration-checks";
import { verifyRestart } from "../helpers/v3-recovery";
import { shareVault } from "../helpers/v3-sharing";
import { syncDevice, testSocket, type Maintenance } from "../helpers/v3-socket";

function client({ sessionCookie, vaultId }: { sessionCookie: string; vaultId: string }) {
  return syncDevice(
    apiRequest,
    vaultId,
    (device) => issueSyncToken(sessionCookie, vaultId, device),
    async (token) => {
      const response = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `synch.v1, synch.auth.${token}`,
        },
      });
      expect(response.status).toBe(101);
      expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("synch.v1");
      const socket = response.webSocket!;
      socket.binaryType = "arraybuffer";
      socket.accept();
      return testSocket(socket, (receive, close) => {
        socket.addEventListener("message", (event) =>
          receive(
            event.data instanceof ArrayBuffer
              ? decodeDownload(event.data)
              : JSON.parse(String(event.data)),
          ),
        );
        socket.addEventListener("close", close);
      });
    },
  );
}

async function setup() {
  const vault = await signUpAndCreateVault();
  const stub = env.SYNC_COORDINATOR.getByName(vault.vaultId);
  const maintenance: Maintenance = {
    sql: (query) =>
      runInDurableObject(stub, async (_, state) => state.storage.sql.exec(query).toArray()),
    collect: () => runInDurableObject(stub, async (instance) => instance.runGc()),
    alarm: () => runInDurableObject(stub, async (instance) => instance.alarm()),
  };
  async function invite() {
    const account = await signUpAccount();
    await plus(vault.organizationId);
    await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(account.userId).run();
    const revoke = await shareVault(apiRequest, vault, account, clientOperation);
    return {
      member: await client({ vaultId: vault.vaultId, sessionCookie: account.sessionCookie }),
      revoke,
    };
  }
  async function seedLegacyWholeBlob(blobId: string, bytes: Uint8Array) {
    await env.SYNC_BLOBS.put(`${vault.vaultId}/${blobId}`, bytes);
    const now = Date.now();
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec(
        `INSERT INTO blobs (blob_id, state, size_bytes, created_at, last_uploaded_at, delete_after)
				 VALUES (?, 'staged', ?, ?, ?, ?)`,
        encodeId(blobId),
        bytes.byteLength,
        now,
        now,
        now + 3_600_000,
      );
      state.storage.sql.exec(
        `UPDATE coordinator_state SET storage_used_bytes = storage_used_bytes + ?`,
        bytes.byteLength,
      );
    });
  }
  return {
    maintenance,
    invite,
    seedLegacyWholeBlob,
    owner: await client(vault),
    peer: await client(vault),
    otherVault: async () => client(await signUpAndCreateVault()),
    setQuota: (storageLimitBytes: number) =>
      initializeCoordinatorState(vault.vaultId, { storageLimitBytes }),
  };
}

integrationChecks(setup, {
  withMaintenance: setup,
  storage: R2BlobObjectStorage.prototype,
  gateway: CoordinatorSocketService.prototype,
});

it("keeps an open socket and resumes leases, writes and receipts after Durable Object eviction", async () => {
  const { owner } = await setup();
  await verifyRestart(owner, async (socket) => {
    await evictDurableObject(env.SYNC_COORDINATOR.getByName(owner.vaultId));
    expect(await socket.request("heartbeat")).toMatchObject({ type: "heartbeat_ack" });
    return { device: owner, socket };
  });
});
