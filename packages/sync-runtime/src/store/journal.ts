import { decodeBase64 } from "@synch/vault-crypto";
import type { JournalBlob, PullWriteIntent } from "./records";

/** Older journals and JSON stores hold Base64. Structured stores hold binary. */
function binary(value: string | Uint8Array | undefined): Uint8Array | undefined {
  return typeof value === "string" ? decodeBase64(value) : value;
}

function bare(blob: JournalBlob): JournalBlob {
  const { ciphertext: _ciphertext, ...metadata } = blob;
  return metadata;
}

/** A journal without its download ciphertext, which stays binary. */
export interface StoredJournal {
  intent: PullWriteIntent;
  source?: Uint8Array;
  target?: Uint8Array;
}

// Strip ciphertext before Rust serializes metadata. Never modify the store's record.
export function splitJournal(intent: PullWriteIntent): StoredJournal {
  if (intent.kind !== "download") return { intent };
  return {
    intent: {
      ...intent,
      source: intent.source && bare(intent.source),
      target: bare(intent.target),
    },
    source: binary(intent.source?.ciphertext),
    target: binary(intent.target.ciphertext),
  };
}
