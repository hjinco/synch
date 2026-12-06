/** A scan rebuilds candidates from persisted local deletions and live remote entries. */
export class ConfigRestore {
  private candidates = new Map<string, string>();

  constructor(
    private readonly preferRemote: (path: string) => boolean,
    private readonly apply: (ids?: readonly string[]) => Promise<number>,
  ) {}

  replace(entries: Map<string, string>) {
    this.candidates = entries;
  }

  hasPending() {
    for (const path of this.candidates.values()) {
      if (this.preferRemote(path)) return true;
    }
    return false;
  }

  async afterPull() {
    const candidates = this.candidates;
    const ids = [...candidates].filter(([, path]) => this.preferRemote(path)).map(([id]) => id);
    if (!ids.length) return;
    await this.apply(ids);
    // Another scan can replace the map while the write is queued.
    for (const id of ids) candidates.delete(id);
  }

  async reapply(requestPull: () => void) {
    try {
      return await this.apply();
    } catch (error) {
      // Retry even when the remote cursor has not changed.
      if (this.hasPending()) requestPull();
      throw error;
    }
  }
}
