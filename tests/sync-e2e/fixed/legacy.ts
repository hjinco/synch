import { expect } from "bun:test";
import type { PendingMutationRow } from "@synch/sync-runtime/store";
import type { TestVault } from "@synch/sync-testkit/account";
import { createTransport } from "@synch/sync-testkit/transport";
import { createSyncCryptoContext } from "@synch/sync-runtime/testing/crypto";
import { blobPath, socketDefaults, socketUrl } from "@synch/sync-runtime/testing";
import { digest } from "./wasm";

type RecordedFile = {
  entryId: string;
  blobId: string;
  mutation?: Pick<PendingMutationRow, "baseRevision" | "mutationId" | "encryptedMetadata">;
};

// A v2 peer can stay online while a v3 reader installs its first revision.
export async function seedLegacy(
  base: string,
  remote: TestVault,
  files: Record<string, Uint8Array>,
  deletion?: {
    path: string;
    finalPath?: string;
    beforeDelete(entryId: string, blobId: string): Promise<void>;
  },
  options: {
    recorded?: Record<string, RecordedFile>;
    replace?: { entryId: string; revision: number };
    omitHash?: boolean;
    beforeCommit?(pending: PendingMutationRow): Promise<void>;
  } = {},
) {
  const { token } = await remote.token(crypto.randomUUID());
  const { protocol, authPrefix } = socketDefaults();
  const net = createTransport();
  const cipher = createSyncCryptoContext(remote.key);
  try {
    const socket = net.createWebSocket(socketUrl(base, remote.id), [protocol, authPrefix + token]);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("Could not connect legacy source"));
    });
    function request(type: string, input: object) {
      const requestId = crypto.randomUUID();
      return new Promise<unknown>((resolve, reject) => {
        socket.onmessage = (event) => {
          const message = JSON.parse(event.data);
          if (message.requestId === requestId) resolve(message);
        };
        socket.onclose = () => reject(new Error("Legacy client disconnected"));
        socket.send(JSON.stringify({ type, requestId, ...input }));
      });
    }
    expect(
      await request("hello", { lastKnownCursor: 0, clientType: "cli", clientVersion: "0.1.0" }),
    ).toMatchObject({ type: "hello_ack" });
    for (const [path, bytes] of Object.entries(files)) {
      const recorded = options.recorded?.[path];
      const entryId = recorded?.entryId ?? options.replace?.entryId ?? crypto.randomUUID();
      const baseRevision = recorded?.mutation?.baseRevision ?? options.replace?.revision ?? 0;
      const blobId = recorded?.blobId ?? crypto.randomUUID();
      const op = "upsert";
      const encryptedMetadata =
        recorded?.mutation?.encryptedMetadata ??
        (await cipher.encryptMetadata(
          { path, hash: options.omitHash ? null : digest(bytes) },
          { entryId, revision: baseRevision + 1, op, blobId },
        ));
      const body = await cipher.encryptBlob(bytes, { blobId });
      const put = await net.httpClient.request({
        url: base + blobPath(remote.id, blobId),
        method: "PUT",
        body: body.slice().buffer,
        headers: { authorization: "Bearer " + token, "x-blob-size": String(body.length) },
      });
      expect(put.status).toBe(201);
      const mutationId = recorded?.mutation?.mutationId ?? crypto.randomUUID();
      const mutation = { entryId, mutationId, baseRevision, op, blobId, encryptedMetadata };
      await options.beforeCommit?.({ ...mutation, op, hash: digest(bytes), createdAt: Date.now() });
      expect(await request("commit_mutations", { mutations: [mutation] })).toMatchObject({
        results: [{ status: "accepted" }],
      });
      if (deletion?.path === path) {
        await deletion.beforeDelete(entryId, mutation.blobId);
        const op = "delete";
        const blobId = null;
        const encryptedMetadata = await cipher.encryptMetadata(
          { path: deletion.finalPath ?? path, hash: null },
          { entryId, revision: baseRevision + 2, op, blobId },
        );
        const remove = {
          entryId,
          mutationId: crypto.randomUUID(),
          baseRevision: baseRevision + 1,
          op,
          blobId,
          encryptedMetadata,
        };
        expect(await request("commit_mutations", { mutations: [remove] })).toMatchObject({
          results: [{ status: "accepted" }],
        });
      }
    }
  } finally {
    cipher.dispose();
    net.close();
  }
}
