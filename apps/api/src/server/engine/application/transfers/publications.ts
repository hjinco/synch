import type { EntrySession } from "../ports/session";
import type { TransferOwner } from "./admission";

export type ReservationCheck = (creating?: boolean) => boolean;
export type PublicationCheck = {
  current: () => boolean;
  // Only the binary WebSocket upload carries an upload plan.
  uploadHash?: Uint8Array;
};

function key(author: TransferOwner, id: string) {
  return JSON.stringify([author.userId, author.localVaultId, id]);
}

// One coordinator owns each vault. Only in-flight requests need tracking:
// after a restart there are no old continuations and receipts live in SQLite.
// A new transfer can reuse even the same live block, IDs and request hash.
export class PendingPublications {
  private readonly active = new Map<string, { generation: number; count: number }>();

  created(author: EntrySession, id: string) {
    const state = this.active.get(key(author, id));
    if (state) state.generation++;
  }

  cancel(author: TransferOwner, id: string) {
    // DELETE can arrive while a PUT is still reading its body or hashing
    // its plan, before SQLite has a reservation to close.
    this.active.delete(key(author, id));
  }

  trackBatch(author: EntrySession, mutations: readonly { transferId?: string }[]) {
    const items = mutations.map((m) =>
      m.transferId ? this.track(author, m.transferId) : undefined,
    );
    return {
      items,
      release(this: void) {
        for (const item of items) item?.release();
      },
    };
  }

  track(author: EntrySession, id: string, canCreate = false) {
    const scope = key(author, id);
    const state = this.active.get(scope) ?? { generation: 0, count: 0 };
    this.active.set(scope, state);
    state.count++;
    // A PUT that saw no reservation can join the first matching creation.
    // A retry can only consume the existing reservation.
    const expected = state.generation + (canCreate ? 1 : 0);
    const current = (creating = false) =>
      this.active.get(scope) === state && state.generation + Number(creating) === expected;
    const release = () => {
      if (--state.count === 0 && this.active.get(scope) === state) this.active.delete(scope);
    };
    return { current, release };
  }
}
