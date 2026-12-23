import { expect } from "bun:test";
import type { PendingMutationRow } from "@synch/sync-runtime/store";
import type { TestVault } from "@synch/sync-testkit/account";
import { createSyncCryptoContext } from "@synch/sync-runtime/testing/crypto";
import { digest } from "./wasm";

type RecordedFile = {
  entryId: string;
  blobId: string;
  mutation?: Pick<PendingMutationRow, "baseRevision" | "mutationId" | "encryptedMetadata">;
};

// Seed pre-existing historical whole-blob rows directly on the test self-host server
// to verify v3 clients still download, convert, merge and restore retained legacy data.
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
  const cipher = createSyncCryptoContext(remote.key);
  async function postSeed(
    mutation: {
      entryId: string;
      mutationId: string;
      baseRevision: number;
      op: "upsert" | "delete";
      blobId: string | null;
      encryptedMetadata: string;
    },
    body?: Uint8Array,
  ) {
    const response = await fetch(`${base}/__test/seed-legacy-whole`, {
      method: "POST",
      headers: {
        "x-legacy-seed": JSON.stringify({ vaultId: remote.id, ...mutation }),
      },
      body: body ? body.slice().buffer : undefined,
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ results: [{ status: "accepted" }] });
  }
  try {
    for (const [path, bytes] of Object.entries(files)) {
      const recorded = options.recorded?.[path];
      const entryId = recorded?.entryId ?? options.replace?.entryId ?? crypto.randomUUID();
      const baseRevision = recorded?.mutation?.baseRevision ?? options.replace?.revision ?? 0;
      const blobId = recorded?.blobId ?? crypto.randomUUID();
      const op = "upsert" as const;
      const encryptedMetadata =
        recorded?.mutation?.encryptedMetadata ??
        (await cipher.encryptMetadata(
          { path, hash: options.omitHash ? null : digest(bytes) },
          { entryId, revision: baseRevision + 1, op, blobId },
        ));
      const body = await cipher.encryptBlob(bytes, { blobId });
      const mutationId = recorded?.mutation?.mutationId ?? crypto.randomUUID();
      const mutation = { entryId, mutationId, baseRevision, op, blobId, encryptedMetadata };
      await options.beforeCommit?.({ ...mutation, op, hash: digest(bytes), createdAt: Date.now() });
      await postSeed(mutation, body);
      if (deletion?.path === path) {
        await deletion.beforeDelete(entryId, mutation.blobId);
        const deleteOp = "delete" as const;
        const deleteBlobId = null;
        const deleteMetadata = await cipher.encryptMetadata(
          { path: deletion.finalPath ?? path, hash: null },
          { entryId, revision: baseRevision + 2, op: deleteOp, blobId: deleteBlobId },
        );
        const remove = {
          entryId,
          mutationId: crypto.randomUUID(),
          baseRevision: baseRevision + 1,
          op: deleteOp,
          blobId: deleteBlobId,
          encryptedMetadata: deleteMetadata,
        };
        await postSeed(remove);
      }
    }
  } finally {
    cipher.dispose();
  }
}
