import { decodeBase64 } from "@synch/vault-crypto";
import type { SyncStore } from "../store/ports";
import type { JournalBlob, PullWriteIntent } from "../store/records";

type RecoveryStore = Pick<SyncStore, "textMerges">;

/** Older journals and JSON stores hold Base64. Structured stores hold binary. */
function binary(value: string | Uint8Array | undefined): Uint8Array | undefined {
  return typeof value === "string" ? decodeBase64(value) : value;
}

function bare({ ciphertext: _, ...blob }: JournalBlob): JournalBlob {
  return blob;
}

/** A journal without its download ciphertext, which stays binary. */
export interface StoredJournal {
  intent: PullWriteIntent;
  source?: Uint8Array;
  target?: Uint8Array;
}

export const journals = {
  journalIds: (store: RecoveryStore) => store.textMerges.listEntryIds(),
  async journal(store: RecoveryStore, id: string): Promise<StoredJournal | null> {
    const intent = await store.textMerges.get(id);
    if (!intent) return null;
    if (intent.kind !== "download") return { intent };
    return {
      intent: { ...intent, source: intent.source && bare(intent.source), target: bare(intent.target) },
      source: binary(intent.source?.ciphertext),
      target: binary(intent.target.ciphertext),
    };
  },
  async putJournal(store: RecoveryStore, intent: PullWriteIntent, source?: Uint8Array, target?: Uint8Array) {
    if (intent.kind !== "download") return await store.textMerges.put(intent);
    const attach = (blob: JournalBlob, ciphertext: Uint8Array | undefined) =>
      ciphertext ? { ...blob, ciphertext } : blob;
    await store.textMerges.put({
      ...intent, source: intent.source && attach(intent.source, source), target: attach(intent.target, target),
    });
  },
  removeJournal: (store: RecoveryStore, id: string) => store.textMerges.remove(id),
};
