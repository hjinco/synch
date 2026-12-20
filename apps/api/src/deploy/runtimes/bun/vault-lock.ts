/**
 * Serializes async work per vault within a single process.
 *
 * Each registry orders only the operations submitted to it. The engine
 * protects shared state across queues with synchronous transactions and
 * per-blob locks.
 *
 * This is separate from the process-level exclusive SQLite lock
 * (`openExclusiveSqliteConnection`), which guards against a second *process*
 * touching the same database file. This lock only protects against races
 * *within* one running process.
 */
export class VaultLockRegistry {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(vaultId: string, fn: () => Promise<T> | T): Promise<T> {
    const previousTail = this.tails.get(vaultId) ?? Promise.resolve();
    let releaseNext: () => void = () => {};
    const ourTail = previousTail.then(
      () =>
        new Promise<void>((resolve) => {
          releaseNext = resolve;
        }),
    );
    this.tails.set(vaultId, ourTail);

    await previousTail;
    try {
      return await fn();
    } finally {
      releaseNext();
      if (this.tails.get(vaultId) === ourTail) {
        this.tails.delete(vaultId);
      }
    }
  }
}
