// The server limits the number of mutations in a commit.
const MAX_COMMIT_MUTATIONS = 100;

export function pushBatchSize(input: {
  ready: number;
  timerExpired: boolean;
  preparationFinished: boolean;
  waitingForMemory: boolean;
}): number {
  // Committing releases reservations that can block all remaining readers.
  if (input.timerExpired || input.preparationFinished || input.waitingForMemory ||
      input.ready >= MAX_COMMIT_MUTATIONS) {
    return Math.min(input.ready, MAX_COMMIT_MUTATIONS);
  }
  return 0;
}
