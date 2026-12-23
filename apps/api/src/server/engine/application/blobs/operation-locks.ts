/** One registry per vault engine. Reserve the entire batch synchronously so
 * overlapping batches cannot deadlock when they name blobs in different orders. */
export class BlobOperationLocks {
  private readonly tails = new Map<string, Promise<void>>();

  // Skip active commit preflights and reservations. The caller must claim
  // the returned IDs synchronously, before yielding to any other request.
  available(ids: readonly string[]) {
    return ids.filter((id) => !this.tails.has(id));
  }

  async run<T>(
    ids: ReadonlySet<string> | readonly string[],
    operation: (waited: boolean) => Promise<T>,
  ): Promise<T> {
    const release = Promise.withResolvers<void>();
    const previous = new Set<Promise<void>>();
    for (const id of ids) {
      const tail = this.tails.get(id);
      if (tail && tail !== release.promise) previous.add(tail);
      this.tails.set(id, release.promise);
    }

    try {
      if (previous.size > 0) await Promise.all(previous);
      return await operation(previous.size > 0);
    } finally {
      for (const id of ids) {
        if (this.tails.get(id) === release.promise) this.tails.delete(id);
      }
      release.resolve();
    }
  }
}
