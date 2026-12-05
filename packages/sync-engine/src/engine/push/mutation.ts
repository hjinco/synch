import type { MutationContent } from "../../contracts/push";

export function referencesBaseBlob(mutation: MutationContent): boolean {
  return mutation.op === "upsert" && mutation.baseRevision > 0 &&
    mutation.blobId !== null && mutation.blobId === mutation.baseBlobId &&
    mutation.hash !== null && mutation.hash === mutation.baseHash;
}
