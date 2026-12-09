import { testPush, type PushDeps } from "../../test-support/operations";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createToken, encryptTestMetadata, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { testSession } from "../../test-support/remote/realtime-session";
import {
  SyncRealtimeError,
  type CommitMutationPayload,
  type CommitMutationsResult,
  type SyncRealtimeSession,
} from "../../realtime-contracts";
import type { PushPendingMutationsResult } from "../../host/uploads";

export function createPushSession(
  commitMutation: SyncRealtimeSession["commitMutation"],
  commitMutations?: SyncRealtimeSession["commitMutations"],
): SyncRealtimeSession {
  return testSession({
    commitMutation,
    async listEntryStates({ sinceCursor }) {
      return { targetCursor: sinceCursor, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
    },
    async commitMutations(mutations): Promise<CommitMutationsResult> {
      if (commitMutations) {
        return await commitMutations(mutations);
      }

      const results = [];
      let cursor = 0;
      for (const mutation of mutations) {
        try {
          const accepted = await commitMutation(mutation);
          cursor = Math.max(cursor, accepted.cursor);
          results.push({ status: "accepted" as const, mutationId: mutation.mutationId, ...accepted });
        } catch (error) {
          if (!(error instanceof SyncRealtimeError)) {
            throw error;
          }
          results.push({
            status: "rejected" as const,
            mutationId: mutation.mutationId,
            entryId: mutation.entryId,
            code: error.code,
            message: error.message,
            expectedBaseRevision: error.details.expectedBaseRevision,
            receivedBaseRevision: error.details.receivedBaseRevision,
          });
        }
      }
      return { cursor, results };
    },
  });
}

export async function ignoreProgress(): Promise<void> {}

export const unusedBlobClient = {
  async uploadBlob(): Promise<void> {
    throw new Error("this test should not upload blobs");
  },
};

export function encryptMutationMetadata({
  baseRevision,
  ...file
}: Omit<Parameters<typeof encryptTestMetadata>[0], "revision"> & { baseRevision: number }) {
  return encryptTestMetadata({ ...file, revision: baseRevision + 1 });
}

export function metadataContextFromPayload(payload: CommitMutationPayload | undefined) {
  if (!payload) {
    throw new Error("missing committed payload");
  }

  return {
    entryId: payload.entryId,
    revision: payload.baseRevision + 1,
    op: payload.op,
    blobId: payload.blobId,
  };
}

export function createPushService(
  store: NonNullable<ReturnType<PushDeps["getSyncStore"]>>,
  options: Partial<Parameters<typeof testPush>[0]> = {},
) {
  return testPush({
    getSyncStore: () => store,
    contentRuntime: options.contentRuntime ?? createTestContentRuntime(),
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    getSyncToken: async () => createToken(),
    blobClient: unusedBlobClient,
    fileReader: unusedFileReader,
    onProgress: ignoreProgress,
    ...options,
  });
}

export { createToken, TEST_VAULT_KEY };

export { putTestBaseBlob } from "../../test-support/fixtures/sync";

export function pushResult(changes: Partial<PushPendingMutationsResult> = {}): PushPendingMutationsResult {
  return {
    cursor: 0,
    mutationsPushed: 0,
    mutationsRequeued: 0,
    filesCreatedOrUpdated: 0,
    filesDeleted: 0,
    conflictsCreated: 0,
    shouldPullAfterPush: false,
    hasMore: false,
    ...changes,
  };
}

export function readFiles(files: Record<string, Uint8Array>) {
  return {
    async readBytes(path: string) {
      const bytes = files[path];
      if (!bytes) throw new Error(`unexpected read for ${path}`);
      return bytes;
    },
  };
}

export function staleRevision(expectedBaseRevision: number, receivedBaseRevision: number) {
  return new SyncRealtimeError(
    "stale_revision",
    `expected base revision ${expectedBaseRevision} but received ${receivedBaseRevision}`,
    { expectedBaseRevision, receivedBaseRevision },
  );
}

const unusedFileReader = {
  async readBytes(): Promise<Uint8Array> {
    throw new Error("this test should not read local files");
  },
};
