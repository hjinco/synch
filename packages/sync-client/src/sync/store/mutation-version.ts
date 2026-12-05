interface MutationVersion {
  mutationId: string;
  baseRevision: number;
}

// Check both the mutation and its base under the entry lock.
export function isCurrentMutation(current: MutationVersion | null, mutation: MutationVersion): boolean {
  return current?.mutationId === mutation.mutationId && current.baseRevision === mutation.baseRevision;
}
