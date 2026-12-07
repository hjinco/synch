export interface SyncEventGateLike {
  isSuppressed(path: string): boolean;
  holdPaths(paths: ReadonlyArray<string | null | undefined>): () => void;
}

export class SyncEventGate implements SyncEventGateLike {
  private readonly counts = new Map<string, number>();

  isSuppressed(path: string): boolean {
    return this.counts.has(path);
  }

  holdPaths(paths: ReadonlyArray<string | null | undefined>): () => void {
    const uniquePaths = [...new Set(paths.filter(isNonEmptyPath))];
    for (const path of uniquePaths) {
      this.counts.set(path, (this.counts.get(path) ?? 0) + 1);
    }

    return () => {
      for (const path of uniquePaths) {
        const next = (this.counts.get(path) ?? 1) - 1;
        if (next <= 0) {
          this.counts.delete(path);
        } else {
          this.counts.set(path, next);
        }
      }
    };
  }

  async suppressPaths<T>(paths: ReadonlyArray<string | null | undefined>, action: () => Promise<T>): Promise<T> {
    const release = this.holdPaths(paths);
    try {
      return await action();
    } finally {
      release();
    }
  }
}

function isNonEmptyPath(path: string | null | undefined): path is string {
  return typeof path === "string" && path.trim().length > 0;
}
