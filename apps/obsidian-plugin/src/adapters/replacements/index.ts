import type { App } from "obsidian";
import { isReservedSyncPath, isPortableVaultPath, vaultPathAliasKey } from "@synch/sync-runtime/rules";
import { ensureDirectory } from "./files";
import { operationId, requireCopy, ROOT } from "./host-files";
import { ReplacementFiles, type Replacement } from "./transaction";

// Local to this installation of this vault, independent of login and the
// currently connected remote vault. Never put file contents in local storage.
const storageKey = "synch.attachmentReplacements.v1";
const queueKey = Symbol.for("synch.attachmentReplacements");
interface Queue {
  tail: Promise<void>;
  recent: Set<string>;
}
type Host = App & { [queueKey]?: Queue };

function queue(app: Host): Queue {
  return app[queueKey] ??= { tail: Promise.resolve(), recent: new Set() };
}

// Plugin reloads can overlap the previous instance's asynchronous I/O.
// Serialize physical operations only, never the network or a database lock.
function exclusive<T>(app: App, run: () => Promise<T>): Promise<T> {
  const state = queue(app);
  const next = state.tail.then(run);
  state.tail = next.then(() => {}, () => {});
  return next;
}

function valid(app: App, record: unknown): record is Replacement {
  if (!record || typeof record !== "object") return false;
  const { id, path, expected, target, started, phase } = record as Partial<Replacement>;
  return typeof id === "string" && operationId.test(id) &&
    typeof path === "string" && isPortableVaultPath(path) &&
    !isReservedSyncPath(vaultPathAliasKey(path), vaultPathAliasKey(app.vault.configDir)) &&
    typeof expected === "string" && /^[a-f0-9]{64}$/.test(expected) &&
    typeof target === "string" && /^[a-f0-9]{64}$/.test(target) &&
    typeof started === "number" && Number.isFinite(new Date(started).getTime()) &&
    (phase === "staging" || phase === "prepared" || phase === "publishing" || phase === "restoring" || phase === "installed");
}

function pending(app: App): Replacement[] {
  const records: unknown = app.loadLocalStorage(storageKey);
  if (records == null) return [];
  if (!Array.isArray(records) || !records.every((r: unknown): r is Replacement => valid(app, r))) {
    throw new Error("Invalid local attachment recovery record");
  }
  const ids = new Set(records.map(record => record.id));
  const paths = new Set(records.map(record => vaultPathAliasKey(record.path)));
  if (ids.size !== records.length || paths.size !== records.length) throw new Error("Duplicate local attachment recovery record");
  return records;
}

function update(app: App, id: string, value?: Replacement): void {
  const records = pending(app).filter(record => record.id !== id);
  if (value) records.push(value);
  app.saveLocalStorage(storageKey, records.length ? records : null);
  const saved = pending(app);
  if (saved.length !== records.length || records.some((r, i) => {
    const actual = saved[i];
    return actual.id !== r.id || actual.path !== r.path || actual.expected !== r.expected ||
      actual.target !== r.target || actual.started !== r.started || actual.phase !== r.phase;
  })) throw new Error("Cannot persist attachment recovery state");
}

function remember(app: App, path: string): void {
  const { recent } = queue(app);
  const key = vaultPathAliasKey(path);
  recent.delete(key);
  recent.add(key);
  if (recent.size > 256) recent.delete(recent.values().next().value!);
}

export function recentlyReplaced(app: Host, path: string): boolean {
  return app[queueKey]?.recent.has(vaultPathAliasKey(path)) ?? false;
}

export async function isInternalDelete(app: App, path: string): Promise<boolean> {
  // Some watchers deliver the capture as a delete, including after reload.
  // Keep genuine deletes once publication is complete.
  const key = vaultPathAliasKey(path);
  const moving = pending(app).some(r =>
    r.phase !== "installed" && r.phase !== "staging" && vaultPathAliasKey(r.path) === key);
  return moving || app.vault.adapter.exists(path);
}

async function finish(app: App, record: Replacement, bytes?: Uint8Array, limit?: number): Promise<boolean> {
  const files = new ReplacementFiles(app.vault.adapter, record, next => update(app, record.id, next), limit);
  if (record.phase !== "staging") remember(app, record.path);
  if (!await files.finish(bytes)) return false;
  update(app, record.id);
  return true;
}

export function recoverReplacements(app: App): Promise<void> {
  return exclusive(app, async () => {
    for (const record of pending(app)) await finish(app, record);
  });
}

export function finishReplacement(app: App, id: string, limit?: number): Promise<void> {
  return exclusive(app, async () => {
    const record = pending(app).find(item => item.id === id);
    if (record) await finish(app, record, undefined, limit);
  });
}

export function replaceAttachment(
  app: App, id: string, path: string, expected: string, target: string, bytes: Uint8Array, signal?: AbortSignal, sourceLimit?: number,
): Promise<boolean> {
  return exclusive(app, async () => {
    const record: Replacement = { id, path, expected, target, started: Date.now(), phase: "staging" };
    if (!valid(app, record)) throw new Error("Invalid attachment replacement");
    const key = vaultPathAliasKey(path);
    let records = pending(app);
    const previous = records.find(other => vaultPathAliasKey(other.path) === key);
    if (previous?.phase === "staging") {
      const cleaned = await finish(app, previous, previous.target === target ? bytes : undefined);
      // Staging never moved the original. Leave unverified bytes isolated
      // under their old UUID, without blocking a new operation on this path.
      if (!cleaned && previous.id !== id) update(app, previous.id);
      records = pending(app);
    }
    if (records.some(other => other.id === id || vaultPathAliasKey(other.path) === key)) {
      throw new Error("Invalid or pending attachment replacement");
    }
    const { adapter } = app.vault;
    await requireCopy(adapter);
    await ensureDirectory(adapter, ROOT);
    const files = new ReplacementFiles(adapter, record, next => update(app, id, next));
    let installed = false;
    try {
      await files.prepare(bytes);
      remember(app, path);
      if (signal?.aborted || !await files.capture(sourceLimit) || signal?.aborted) return false;
      installed = await files.publish(bytes.length);
      return installed;
    } finally {
      // Roll back immediately if possible. If this also fails, startup or
      // the next recovery pass owns the record and the captured bytes.
      if (!installed) {
        const saved = pending(app).find(item => item.id === id);
        if (saved) await finish(app, saved, bytes);
      }
    }
  });
}
