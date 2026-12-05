import type { MutationOp } from "../entries";

interface MutationVersion {
  mutationId: string;
  baseRevision: number;
}

interface MutationContent {
  op: MutationOp;
  baseRevision: number;
  blobId: string | null;
  baseBlobId?: string | null;
  hash: string | null;
  baseHash?: string | null;
}

export function referencesBaseBlob(mutation: MutationContent): boolean {
  return mutation.op === "upsert" && mutation.baseRevision > 0 &&
    mutation.blobId !== null && mutation.blobId === mutation.baseBlobId &&
    mutation.hash !== null && mutation.hash === mutation.baseHash;
}

// Check both the mutation and its base under the entry lock.
export function isCurrentMutation(current: MutationVersion | null, mutation: MutationVersion): boolean {
  return current?.mutationId === mutation.mutationId && current.baseRevision === mutation.baseRevision;
}
