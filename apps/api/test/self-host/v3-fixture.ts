import { rmSync } from "node:fs";
import path from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/bun/local-disk-object-storage";
import * as coordinator from "../../src/server/composition/coordinator";
import { encodeId } from "../../src/server/db/do/uuid";
import type { BlobObjectRepository } from "../../src/server/engine";
import { CoordinatorClient } from "../../src/server/modules/sync";
import { createApiRequest } from "../helpers/api-client";
import { runVaultClient } from "../helpers/vault-client.mjs";
import { decodeDownload } from "../helpers/v3-binary";
import { shareVault } from "../helpers/v3-sharing";
import { syncDevice, testSocket, type Maintenance } from "../helpers/v3-socket";
import { bootServer, connectSocket, decodeMessage, signUpAndCreateVault } from "./harness";

// Reuse the server's exclusive SQLite connection and its actual maintenance jobs.
export async function setupWithMaintenance(storage?: BlobObjectRepository) {
  const create = vi.spyOn(coordinator, "createCoordinatorApplication");
  try {
    const { server, api, dataDir, runtime, baseUrl } = await bootServer(
      undefined,
      undefined,
      storage,
    );
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const vault = await signUpAndCreateVault(api);
    const client = () => bunDevice({ api, baseUrl }, vault.sessionCookie, vault.vaultId);
    const owner = await client();
    const peer = await client();
    expect(create).toHaveBeenCalledOnce();
    const [{ storageHandle }] = create.mock.calls[0];
    const { services } = create.mock.results[0].value;
    const blobStorage = storage ?? new LocalDiskBlobObjectStorage(path.join(dataDir, "blobs"));
    async function otherVault() {
      const other = await api.createVault(vault);
      return bunDevice({ api, baseUrl }, other.sessionCookie, other.vaultId);
    }
    async function setQuota(storageLimitBytes: number) {
      const coordinatorClient = new CoordinatorClient(runtime.coordinatorNamespace);
      const response = await coordinatorClient.applyVaultPolicy(vault.vaultId, {
        syncedVaults: 1,
        storageLimitBytes,
        versionHistoryRetentionDays: 1,
      });
      expect(await response.json()).toMatchObject({ applied: true });
    }
    async function invite() {
      const account = await api.signUpAccount({
        email: "member@test.invalid",
        password: "another correct horse battery",
        name: "Member",
      });
      const revoke = await shareVault(
        createApiRequest(baseUrl, (req) => fetch(req)),
        vault,
        account,
        runVaultClient,
      );
      return {
        member: await bunDevice({ api, baseUrl }, account.sessionCookie, vault.vaultId),
        revoke,
      };
    }
    async function seedLegacyWholeBlob(blobId: string, bytes: Uint8Array) {
      const payload = new Uint8Array(bytes);
      const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
      await blobStorage.putCiphertext(`${vault.vaultId}/${blobId}`, payload, checksum);
      const now = Date.now();
      storageHandle.exec(
        `INSERT INTO blobs (blob_id, state, size_bytes, created_at, last_uploaded_at, delete_after)
				 VALUES (?, 'staged', ?, ?, ?, ?)`,
        encodeId(blobId),
        bytes.byteLength,
        now,
        now,
        now + 3_600_000,
      );
      storageHandle.exec(
        `UPDATE coordinator_state SET storage_used_bytes = storage_used_bytes + ?`,
        bytes.byteLength,
      );
    }
    const maintenance: Maintenance = {
      sql: async (query) => storageHandle.exec(query).toArray(),
      collect: () => services.runGc(),
      alarm: () => services.handleAlarm(),
    };
    return { owner, peer, otherVault, setQuota, invite, seedLegacyWholeBlob, maintenance };
  } finally {
    create.mockRestore();
  }
}

export async function setup(storage?: BlobObjectRepository) {
  return setupWithMaintenance(storage);
}

export function bunDevice(
  { baseUrl, api }: Pick<Awaited<ReturnType<typeof bootServer>>, "baseUrl" | "api">,
  sessionCookie: string,
  vaultId: string,
  deviceId?: string,
) {
  const request = createApiRequest(baseUrl, (req) => fetch(req));
  return syncDevice(
    request,
    vaultId,
    (device) => api.issueSyncToken(sessionCookie, vaultId, device),
    async (token) => {
      const socket = await connectSocket(baseUrl, vaultId, token);
      expect(socket.protocol).toBe("synch.v1");
      socket.binaryType = "arraybuffer";
      return testSocket(socket, (receive, close) => {
        socket.on("message", (data) =>
          receive(data instanceof ArrayBuffer ? decodeDownload(data) : decodeMessage(data)),
        );
        socket.on("close", (code, reason) => close({ code, reason: reason.toString() }));
      });
    },
    deviceId,
  );
}
