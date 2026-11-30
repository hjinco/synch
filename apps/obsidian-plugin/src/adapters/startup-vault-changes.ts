import { TFile, type Plugin } from "obsidian";
import { readLocalVaultId } from "./dexie-store/local-vault";

export type StartupVaultChange =
  | { operation: "delete"; path: string }
  | { operation: "rename"; oldPath: string; path: string };

type Replay = (change: StartupVaultChange, file: TFile | null, signal: AbortSignal) => Promise<void>;

// A plugin reload can overlap a file read from the previous instance. The
// same App hosts both instances even when Obsidian re-evaluates the bundle.
const replayKey = Symbol.for("synch.startupVaultReplay");
type ReplayHost = Plugin["app"] & { [replayKey]?: Promise<void> };

function isChange(value: unknown): value is StartupVaultChange {
  if (!value || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" ||
      !("operation" in value)) return false;
  return value.operation === "delete" || (value.operation === "rename" &&
    "oldPath" in value && typeof value.oldPath === "string");
}

/** The first scan recovers ordinary edits. Record path changes in event order
 * until the local store can apply them, including deletes that vacate a path. */
export class VaultEventReadiness {
  private capturing = true;
  private signal?: AbortSignal;
  private replay?: Replay;
  private pending?: StartupVaultChange[];
  private storageKey?: string;
  private readonly observedFiles = new WeakMap<StartupVaultChange, TFile>();

  constructor(private readonly plugin: Plugin) {}

  registerReplay(replay: Replay): void {
    this.replay = replay;
  }

  get activeConnection(): AbortSignal | null {
    return this.signal && !this.signal.aborted ? this.signal : null;
  }

  capture(change: StartupVaultChange, file: TFile): void {
    if (!this.capturing) return;
    this.changes().push(change);
    this.observedFiles.set(change, file);
    this.persist();
  }

  async activate(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const host: ReplayHost = this.plugin.app;
    const previous = host[replayKey];
    const replay = async () => {
      if (previous) await previous.catch(() => {});
      while (!signal.aborted && this.replay && this.changes().length) {
        const change = this.changes()[0];
        const file = change.operation === "rename" ? this.resolveRenamedFile(change) : null;
        await this.replay(change, file, signal);
        if (signal.aborted) return;
        // A crash after applying this operation can repeat only this head:
        // no subsequent operation may claim either path until it is removed.
        const pending = this.changes();
        pending.shift();
        try {
          this.persist();
        } catch (error) {
          pending.unshift(change);
          throw error;
        }
      }
      if (!signal.aborted) {
        this.signal = signal;
        this.capturing = false;
      }
    };
    const done = replay();
    host[replayKey] = done;
    try {
      await done;
    } finally {
      if (host[replayKey] === done) delete host[replayKey];
    }
  }

  restart(): void {
    this.signal = undefined;
    this.capturing = true;
  }

  suspend(): void {
    this.signal = undefined;
    this.capturing = false;
  }

  discard(): void {
    this.suspend();
    this.changes();
    if (this.storageKey) this.plugin.app.saveLocalStorage(this.storageKey, null);
    this.pending = undefined;
    this.storageKey = undefined;
  }

  private changes(): StartupVaultChange[] {
    if (!this.pending) {
      const localId = readLocalVaultId(this.plugin);
      this.storageKey = localId ? `synch.startupVaultChanges.${localId}` : undefined;
      const saved: unknown = this.storageKey ? this.plugin.app.loadLocalStorage(this.storageKey) : null;
      this.pending = Array.isArray(saved) && saved.every(isChange) ? [...saved] : [];
    }
    return this.pending;
  }

  private persist(): void {
    if (this.storageKey && this.pending) {
      this.plugin.app.saveLocalStorage(this.storageKey, this.pending.length ? [...this.pending] : null);
    }
  }

  private resolveRenamedFile(change: StartupVaultChange): TFile | null {
    const observed = this.observedFiles.get(change);
    if (observed) {
      return this.plugin.app.vault.getAbstractFileByPath(observed.path) === observed ? observed : null;
    }
    // After reload there is no TFile reference. Follow only this file's moves
    // through the unprocessed suffix, stopping when its identity is deleted.
    let path = change.path;
    for (const later of this.changes().slice(1)) {
      if (later.operation === "delete" && later.path === path) return null;
      if (later.operation === "rename" && later.oldPath === path) path = later.path;
    }
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }
}
