import Dexie, { type Table } from "dexie/dist/dexie.mjs";
import type { Plugin } from "obsidian";
import {
  InMemorySyncDiagnostics,
  MAX_SYNC_DIAGNOSTIC_ENTRIES,
  type SyncDiagnosticRecord,
} from "@synch/sync-runtime/diagnostics";
import { getOrCreateSecretScopeId } from "./secret-scope";
import { logAttachmentReads } from "./replacements/files";

// The vault's App survives plugin reloads, including re-evaluation of this module.
const closingSessions = Symbol.for("synch.diagnostics.closingSessions");
type DiagnosticsHost = Plugin["app"] & { [closingSessions]?: Set<Promise<void>> };

/** Kept on this device, outside the vault's synchronized files. */
export class ObsidianSyncDiagnostics extends InMemorySyncDiagnostics {
  private readonly host: DiagnosticsHost = this.plugin.app;
  private db?: Dexie;
  private table?: Table<SyncDiagnosticRecord, number>;
  private pending: SyncDiagnosticRecord[] = [];
  private timer?: number;
  private writing: Promise<void> = Promise.resolve();
  private stopLoggingAttachments?: () => void;

  constructor(private readonly plugin: Plugin) {
    super(plugin.manifest.version);
  }

  initialize(): Promise<void> {
    const adapter = this.plugin.app.vault?.adapter;
    if (adapter) this.stopLoggingAttachments = logAttachmentReads(adapter, this);
    try {
      const db = new Dexie(`synch:diagnostics:${getOrCreateSecretScopeId(this.plugin)}`);
      db.version(1).stores({ records: "++" });
      this.db = db;
      this.writing = this.restoreHistory(db);
    } catch {
      // IndexedDB can be unavailable; the current session still has diagnostics.
    }
    this.record({ type: "session_started", pluginVersion: this.plugin.manifest.version });
    return this.flush();
  }

  private async restoreHistory(db: Dexie): Promise<void> {
    const closing = this.host[closingSessions];
    if (closing) await Promise.allSettled(closing);
    let previous: SyncDiagnosticRecord[];
    try {
      const table = db.table<SyncDiagnosticRecord, number>("records");
      previous = await table.reverse().limit(MAX_SYNC_DIAGNOSTIC_ENTRIES).toArray();
      this.table = table;
    } catch {
      db.close();
      this.db = undefined;
      return;
    }

    const available = MAX_SYNC_DIAGNOSTIC_ENTRIES - this.records.length;
    this.records.unshift(...previous.slice(0, available).reverse());
    if (previous.length) this.notify();
  }

  recordFormatted(record: Omit<SyncDiagnosticRecord, "timestamp">): void {
    this.append({ timestamp: new Date().toISOString(), ...record });
  }

  protected override append(record: SyncDiagnosticRecord): void {
    super.append(record);
    if (!this.db) return;
    this.pending.push(record);
    if (this.pending.length > MAX_SYNC_DIAGNOSTIC_ENTRIES) this.pending.shift();
    this.timer ??= window.setTimeout(() => {
      void this.flush();
    }, 100);
  }

  flush(): Promise<void> {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending;
    this.pending = [];
    if (!batch.length) return this.writing;

    this.writing = this.writing
      .then(() => {
        const table = this.table;
        if (!table) return;
        return Dexie.ignoreTransaction(() =>
          table.db.transaction("rw", table, async () => {
            const lastKey = await table.bulkAdd(batch);
            // Auto-generated keys increase monotonically, including across clear().
            await table
              .where(":id")
              .belowOrEqual(lastKey - MAX_SYNC_DIAGNOSTIC_ENTRIES)
              .delete();
          }),
        );
      })
      .catch(() => {
        // Quota or I/O failures must not interrupt vault operations.
      });
    return this.writing;
  }

  override async clear(): Promise<void> {
    const lastRecord = this.records[this.records.length - 1];
    const cleared = this.flush().then(() => this.table?.clear());
    this.writing = cleared.catch(() => {});
    await cleared;
    // Keep records appended while deletion was pending, including after a retry.
    const index = lastRecord ? this.records.indexOf(lastRecord) : -1;
    if (index >= 0) {
      this.records.splice(0, index + 1);
      this.notify();
    }
  }

  async close(syncStopped?: Promise<void>): Promise<void> {
    const closing = (this.host[closingSessions] ??= new Set());
    const closed = (syncStopped ?? Promise.resolve()).finally(async () => {
      this.stopLoggingAttachments?.();
      await this.flush();
      this.table = undefined;
      this.db?.close();
      this.db = undefined;
    });
    closing.add(closed);
    try {
      await closed;
    } finally {
      closing.delete(closed);
      if (!closing.size) delete this.host[closingSessions];
    }
  }
}
