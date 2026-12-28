import type { Plugin } from "obsidian";

// IndexedDB is authoritative. This vault-local marker also invalidates
// prepared previews synchronously across windows.
const key = "synch.traceCleared";

export class ClearMarker {
  private seen?: string;
  readable = true;
  constructor(private readonly app: Plugin["app"]) {
    this.seen = this.read();
  }

  private read() {
    try {
      const value: unknown = this.app.loadLocalStorage(key);
      this.readable = typeof value === "string" || this.seen === undefined;
      return typeof value === "string" ? value : undefined;
    } catch {
      this.readable = false;
      return undefined;
    }
  }

  // Capture the last observed generation synchronously, before the first
  // database read yields. Missing markers represent the never-cleared DB.
  get generation() { return this.readable ? this.seen ?? "" : undefined; }

  publish(generation: string) {
    try {
      this.app.saveLocalStorage(key, generation);
      if (this.read() !== generation) return false;
      this.seen = generation;
      return true;
    } catch { return false; }
  }

  changed() {
    const value = this.read();
    if (!value || value === this.seen) return;
    this.seen = value;
    return value;
  }

  listen(check: () => void) {
    const handler = (event: StorageEvent) => {
      if (event.key?.includes(key)) check();
    };
    window.addEventListener?.("storage", handler);
    return () => window.removeEventListener?.("storage", handler);
  }
}
