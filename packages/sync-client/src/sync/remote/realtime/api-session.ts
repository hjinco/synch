import type { PresenceSelection } from "../presence";
import type {
  CommitAcceptedResult,
  CommitMutationPayload,
  HelloAckMessage,
  PurgeDeletedEntryPayload,
  RealtimeSessionState,
  RestoreEntryVersionPayload,
  SyncRealtimeSession,
} from "./protocol";
import { expectReply, normalizePresenceEntryIds, SyncRealtimeError } from "./protocol";
import type { SyncRealtimeSocketSession } from "./socket-session";

export class SyncRealtimeApiSession implements SyncRealtimeSession {
  readonly serverCursor: number;
  readonly presenceSupported: boolean;

  constructor(
    private readonly transport: SyncRealtimeSocketSession,
    hello: HelloAckMessage,
    private readonly state: RealtimeSessionState,
  ) {
    this.serverCursor = hello.cursor;
    this.presenceSupported = hello.presenceSupported === true;
  }

  get storageUsedBytes(): number {
    return this.state.storageStatus.storageUsedBytes;
  }

  get storageLimitBytes(): number {
    return this.state.storageStatus.storageLimitBytes;
  }

  get maxFileSizeBytes(): number {
    return this.state.policy.maxFileSizeBytes;
  }

  watchStorageStatus(): void {
    this.transport.send({ type: "watch_storage_status" });
  }

  unwatchStorageStatus(): void {
    this.transport.send({ type: "unwatch_storage_status" });
  }

  watchPresence(entryIds: string[]): void {
    if (!this.presenceSupported) return;
    this.transport.send({
      type: "watch_presence",
      entryIds: normalizePresenceEntryIds(entryIds),
    });
  }

  unwatchPresence(): void {
    if (!this.presenceSupported) return;
    this.transport.send({ type: "unwatch_presence" });
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    if (!this.presenceSupported) return;
    this.transport.send({
      type: "presence_update",
      entryId,
      selection,
    });
  }

  clearPresence(): void {
    if (!this.presenceSupported) return;
    this.transport.send({ type: "presence_clear" });
  }

  async listEntryStates(input: Parameters<SyncRealtimeSession["listEntryStates"]>[0]) {
    const message = await this.transport.request({
      type: "list_entry_states",
      sinceCursor: input.sinceCursor,
      targetCursor: input.targetCursor,
      after: input.after,
      limit: input.limit,
      ...(input.entryIds ? { entryIds: input.entryIds } : {}),
    });

    expectReply(message, "entry_states_listed", "list entry states");

    const { targetCursor, totalEntries, hasMore, nextAfter, entries } = message;
    return { targetCursor, totalEntries, hasMore, nextAfter, entries };
  }

  async listEntryVersions(input: Parameters<SyncRealtimeSession["listEntryVersions"]>[0]) {
    const message = await this.transport.request({
      type: "list_entry_versions",
      entryId: input.entryId,
      before: input.before,
      limit: input.limit,
    });

    expectReply(message, "entry_versions_listed", "list entry versions");

    const { entryId, versions, hasMore, nextBefore } = message;
    return { entryId, versions, hasMore, nextBefore };
  }

  async listDeletedEntries(input: Parameters<SyncRealtimeSession["listDeletedEntries"]>[0]) {
    const message = await this.transport.request({
      type: "list_deleted_entries",
      before: input.before,
      limit: input.limit,
    });

    expectReply(message, "deleted_entries_listed", "list deleted entries");

    const { entries, hasMore, nextBefore } = message;
    return { entries, hasMore, nextBefore };
  }

  async restoreEntryVersion(input: RestoreEntryVersionPayload) {
    const message = await this.transport.request({
      type: "restore_entry_version",
      entryId: input.entryId,
      versionId: input.versionId,
      baseRevision: input.baseRevision,
      op: input.op,
      blobId: input.blobId,
      encryptedMetadata: input.encryptedMetadata,
    });

    expectReply(message, "entry_version_restored", "restore entry version");

    const { entryId, restoredFromVersionId, restoredFromRevision, cursor, revision } = message;
    return { entryId, restoredFromVersionId, restoredFromRevision, cursor, revision };
  }

  async restoreEntryVersions(input: RestoreEntryVersionPayload[]) {
    const message = await this.transport.request({
      type: "restore_entry_versions",
      restores: input,
    });

    expectReply(message, "entry_versions_restored", "restore entry versions");

    const { cursor, results } = message;
    return { cursor, results };
  }

  async purgeDeletedEntries(input: PurgeDeletedEntryPayload[]) {
    const message = await this.transport.request({
      type: "purge_deleted_entries",
      entries: input,
    });

    expectReply(message, "deleted_entries_purged", "purge deleted entries");

    const { results } = message;
    return { results };
  }

  async detachLocalVault(): Promise<void> {
    const message = await this.transport.request({
      type: "detach_local_vault",
    });

    expectReply(message, "local_vault_detached", "local vault detach");
  }

  async commitMutation(mutation: CommitMutationPayload): Promise<CommitAcceptedResult> {
    const batch = await this.commitMutations([mutation]);
    const result = batch.results[0];
    if (!result) {
      throw new Error("commit batch returned no result");
    }

    if (result.status === "rejected") {
      throw new SyncRealtimeError(result.code, result.message, {
        expectedBaseRevision: result.expectedBaseRevision,
        receivedBaseRevision: result.receivedBaseRevision,
      });
    }
    return {
      cursor: result.cursor,
      entryId: result.entryId,
      revision: result.revision,
    };
  }

  async commitMutations(mutations: CommitMutationPayload[]) {
    const message = await this.transport.request({
      type: "commit_mutations",
      mutations,
    });

    expectReply(message, "commit_mutations_committed", "commit batch");

    const { cursor, results } = message;
    return { cursor, results };
  }

  close(): void {
    this.transport.close();
  }
}
