import { pushNow } from "../../test-support/scheduler";
import { onTestFinished } from "vitest";
import { testPush, testScan, type PushDeps, type ScanDeps } from "../../test-support/operations";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createToken, encryptTestMetadata, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { testSession } from "../../test-support/remote/realtime-session";
import { SyncRealtimeError } from "../../realtime-contracts";
import { type CommitAcceptedResult, type CommitMutationPayload, type CommitMutationsResult, type SyncRealtimeSession } from "../../test-support/remote/session-contracts";

export function localFile(path: string, bytes: Uint8Array) {
  return { path, mtime: 10, size: bytes.byteLength, readBytes: async () => bytes };
}

export function createScan(
  store: NonNullable<ReturnType<ScanDeps["getSyncStore"]>>,
  options: Partial<ScanDeps> = {},
) {
  return testScan({
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime(),
    scanner: { listFiles: async () => [] },
    ...options,
  });
}

export type TestCommit = (mutation: CommitMutationPayload) => Promise<CommitAcceptedResult>;

export function createPushSession(
  commitMutation: TestCommit,
  commitMutations?: SyncRealtimeSession["commitMutations"],
): SyncRealtimeSession {
  return testSession({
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
    ...options,
  });
}

// Reconnect the same runtime so Rust retains staged blob IDs between attempts.
export function pushAcrossReconnects(service: ReturnType<typeof testPush>, session: SyncRealtimeSession) {
  let failure: { error: unknown } | undefined;
  const loop = service.openLoop(session, {
    onError: error => { failure = { error }; },
    onRetryScheduled: () => { failure ??= { error: new Error("Unexpected sync retry") }; },
    onTerminalStop: reason => { failure ??= { error: new Error(reason.type) }; },
  });
  onTestFinished(() => loop.dispose());
  return async () => {
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      if (failure) throw failure.error;
    } finally {
      failure = undefined;
      loop.stopAutoSync();
    }
  };
}

export { createToken, TEST_VAULT_KEY };

export { putTestBaseBlob } from "../../test-support/fixtures/sync";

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
