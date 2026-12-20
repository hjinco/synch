import type { EntrySession } from "../ports/session";
import type { ManifestRead } from "../../domain/transfers/download";
import { check } from "../errors";

export type TransferOwner = Pick<EntrySession, "userId" | "localVaultId">;

function scope(author: TransferOwner, id: string, rootId?: string) {
  return JSON.stringify([author.userId, author.localVaultId, id, rootId]);
}

// The coordinator can receive a cancellation while still establishing the
// identity of a prior HTTP request. Keep only cancellations overlapping those
// checks, and match the user/device only after the request is authenticated.
export class TransferAdmissions {
  private readonly pending = new Set<Set<string>>();
  private readonly reads = new Map<string, { count: number }>();

  start() {
    const cancelled = new Set<string>();
    this.pending.add(cancelled);
    return {
      finish: () => this.pending.delete(cancelled),
      forAuthor(author: EntrySession) {
        const stopped = (id: string, rootId?: string) =>
          cancelled.size > 0 && cancelled.has(scope(author, id, rootId));
        return {
          stopped,
          check(this: void, id: string, rootId?: string) {
            check(!stopped(id, rootId), rootId ? "read_cancelled" : "upload_cancelled");
          },
        };
      },
    };
  }

  // A release or expiry can overtake requests waiting for input or quota.
  // Reacquiring the same ID creates an independent group.
  async watchRead<T>(
    author: TransferOwner,
    ref: ManifestRead,
    action: (current: () => boolean) => Promise<T>,
  ) {
    const key = scope(author, ref.readId, ref.rootId);
    const group = this.reads.get(key) ?? { count: 0 };
    group.count++;
    this.reads.set(key, group);
    const current = () => this.reads.get(key) === group;
    try {
      return await action(current);
    } finally {
      if (--group.count === 0 && current()) this.reads.delete(key);
    }
  }

  cancel(author: TransferOwner, id: string, rootId?: string) {
    if (!this.pending.size && (!rootId || !this.reads.size)) return;
    const key = scope(author, id, rootId);
    if (rootId) this.reads.delete(key);
    for (const requests of this.pending) requests.add(key);
  }
}
