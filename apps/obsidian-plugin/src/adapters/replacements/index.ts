import type { App, DataAdapter } from "obsidian";
import {
  DEFAULT_VAULT_CONFIG_SYNC_RULES, isForbiddenVaultPath, isPortableVaultPath, isReservedSyncPath,
  shouldSyncVaultConfigPath, vaultPathAliasKey,
} from "@synch/sync-runtime/rules";
import { hashBytes } from "@synch/sync-runtime/content";
import { toArrayBuffer } from "@synch/vault-crypto";
import { digest, ensureDirectory, StorageCheckError } from "./files";
import { operationId, ROOT, writeMode } from "./host-files";
import { ReplacementFiles, type Replacement } from "./transaction";

// Local to this installation of this vault, independent of login and the
// currently connected remote vault. Never put file contents in local storage.
const storageKey = "synch.attachmentReplacements.v1";
const queueKey = Symbol.for("synch.attachmentReplacements");
interface Creates {
  written: Promise<void>;
  tail: Promise<void>;
  count: number;
}
interface Queue {
  tail: Promise<void>;
  recent: Set<string>;
  creates?: Creates;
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

// Only the adapter knows every spelling of a file. Serialize the final
// existence check and write, then overlap up to four bounded readbacks.
// Recovery, replacements and older plugin instances all wait for tail.
type Readback = () => Promise<boolean>;
function queueCreate(app: App, create: () => Promise<Readback | false>): Promise<boolean> {
  const state = queue(app);
  const current = state.creates;
  const group = current && current.tail === state.tail && current.count < 4 ? current : undefined;
  const write = (group?.written ?? state.tail).then(create);
  const next = write.then(verify => verify && verify());
  const written = write.then(() => {}, () => {});
  const settled = next.then(() => {}, () => {});
  state.tail = Promise.all([state.tail, settled]).then(() => {});
  state.creates = { written, tail: state.tail, count: (group?.count ?? 0) + 1 };
  return next;
}

// Recovery may have to return a captured original even after the user
// disables the category. Only the managed settings allowlist is eligible.
const allSettings = {
  ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true,
  communityPluginList: true, communityPluginFiles: true, communityPluginData: true,
};

function validPath(path: string, dir: string, config: unknown): boolean {
  const key = vaultPathAliasKey(path);
  const root = vaultPathAliasKey(dir);
  if (config === undefined) return !isReservedSyncPath(key, root);
  if (config !== true) return false;
  const original = path.split("/")[0];
  return !isForbiddenVaultPath(key, vaultPathAliasKey(original)) && shouldSyncVaultConfigPath(path, allSettings, original);
}

function valid(app: App, record: unknown): record is Replacement {
  if (!record || typeof record !== "object") return false;
  const { id, path, expected, target, started, phase, config } = record as Partial<Replacement>;
  return typeof id === "string" && operationId.test(id) &&
    typeof path === "string" && isPortableVaultPath(path) &&
    validPath(path, app.vault.configDir, config) &&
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

// Keep a previous config directory's journal dormant until the user
// switches back. It cannot authorize a write in the current vault layout.
function activeRecords(app: App): Replacement[] {
  return pending(app).filter(r => !r.config || r.path.startsWith(app.vault.configDir + "/"));
}

function update(app: App, id: string, value?: Replacement): void {
  const records = pending(app).filter(record => record.id !== id);
  if (value) records.push(value);
  app.saveLocalStorage(storageKey, records.length ? records : null);
  const saved = pending(app);
  if (saved.length !== records.length || records.some((r, i) => {
    const actual = saved[i];
    return actual.id !== r.id || actual.config !== r.config || actual.path !== r.path || actual.expected !== r.expected ||
      actual.target !== r.target || actual.started !== r.started || actual.phase !== r.phase;
  })) throw new Error("Cannot persist attachment recovery state");
}

function remember(app: App, path: string): void {
  const { recent } = queue(app);
  const key = vaultPathAliasKey(path);
  recent.delete(key);
  recent.add(key);
  if (recent.size > 256) {
    const oldest = recent.values().next();
    if (!oldest.done) recent.delete(oldest.value);
  }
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

// Recovery reads one file at a time. Only stat files the current phase
// can inspect. Staging has never moved the live file.
async function largestRecoveryFile(app: App, records: Replacement[]): Promise<number | null> {
  if (!records.length) return null;
  let largest = 0;
  for (const { id, path, phase } of records) {
    const prefix = ROOT + "/" + id;
    const names = [prefix + ".incoming"];
    if (phase !== "staging") names.push(prefix + ".source", path);
    if (phase === "publishing" || phase === "restoring") names.push(prefix + ".partial");
    for (const name of names) {
      const stat = await app.vault.adapter.stat(name);
      if (stat?.type !== "file") continue;
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("Invalid recovery size");
      largest = Math.max(largest, stat.size);
    }
  }
  return largest;
}

export function recoverySize(app: App): Promise<number | null> {
  return exclusive(app, () => largestRecoveryFile(app, activeRecords(app)));
}

export function recoverReplacements(app: App, limit?: number): Promise<void> {
  return exclusive(app, async () => {
    const records = activeRecords(app);
    // Signed-out startup precedes the runtime. It can still serialize
    // recovery and bound reads to the sizes observed on this pass.
    const bound = limit ?? await largestRecoveryFile(app, records);
    if (bound === null) return;
    for (const record of records) await finish(app, record, undefined, bound);
  });
}

export function finishReplacement(app: App, id: string, limit?: number): Promise<void> {
  return exclusive(app, async () => {
    const record = activeRecords(app).find(item => item.id === id);
    if (record) await finish(app, record, undefined, limit);
  });
}

async function writeDirect(adapter: DataAdapter, path: string, bytes: Uint8Array, target: string): Promise<Readback> {
  const length = bytes.length;
  await adapter.writeBinary(path, toArrayBuffer(bytes));
  return async () => await digest(adapter, path, length) === target;
}

// Other apps can still write between the final check and the native write.
export function createDirect(
  app: App, path: string, bytes: Uint8Array, allowed: () => boolean, expected?: string,
): Promise<boolean> {
  if (!isPortableVaultPath(path)) return Promise.resolve(false);
  const key = vaultPathAliasKey(path);
  return queueCreate(app, async () => {
    const { adapter } = app.vault;
    if (!allowed()) return false;
    if (pending(app).some(record => vaultPathAliasKey(record.path) === key)) return false;
    const target = expected ?? await hashBytes(bytes);
    if (await adapter.exists(path) || !allowed()) return false;
    return writeDirect(adapter, path, bytes, target);
  });
}

export function replaceAttachment(
  app: App, id: string, path: string, expected: string, target: string, bytes: Uint8Array, signal?: AbortSignal, sourceLimit?: number,
  policy?: { config: boolean; allowed(): boolean },
): Promise<boolean> {
  return exclusive(app, async () => {
    const record: Replacement = { id, path, expected, target, started: Date.now(), phase: "staging" };
    const allowed = () => !signal?.aborted && (!policy || (
      policy.config === path.startsWith(app.vault.configDir + "/") && policy.allowed()
    ));
    if (!allowed()) return false;
    if (policy?.config) record.config = true;
    if (!valid(app, record)) throw new Error("Invalid attachment replacement");
    const key = vaultPathAliasKey(path);
    let records = pending(app);
    // Rollback shares the active grant. Leave larger private files for
    // recovery, which stats them again before reserving its own window.
    const cleanupLimit = sourceLimit === undefined ? undefined : Math.max(sourceLimit, bytes.length);
    const previous = records.find(other => vaultPathAliasKey(other.path) === key);
    if (previous?.phase === "staging") {
      let cleaned = false;
      try {
        cleaned = await finish(app, previous, previous.target === target ? bytes : undefined, cleanupLimit);
      } catch (error) {
        if (!(error instanceof StorageCheckError && error.code === "FILE_CHANGED") || previous.id === id) throw error;
      }
      // Staging never moved the original. Leave unverified bytes isolated
      // under their old UUID, without blocking a new operation on this path.
      if (!cleaned && previous.id !== id) update(app, previous.id);
      records = pending(app);
    }
    if (records.some(other => other.id === id || vaultPathAliasKey(other.path) === key)) {
      throw new Error("Invalid or pending attachment replacement");
    }
    const { adapter } = app.vault;
    const mode = await writeMode(adapter);
    if (mode === "unsupported") {
      if (policy) return false;
      throw new Error("Storage cannot safely copy a file");
    }
    if (mode === "direct") {
      if (await hashBytes(bytes) !== target) throw new Error("Invalid attachment content");
      try {
        if (await digest(adapter, path, sourceLimit) !== expected || !allowed()) return false;
      } catch (error) {
        if (error instanceof StorageCheckError && error.code === "FILE_CHANGED") return false;
        throw error;
      }
      remember(app, path);
      const verify = await writeDirect(adapter, path, bytes, target);
      return verify();
    }
    await ensureDirectory(adapter, ROOT);
    const files = new ReplacementFiles(adapter, record, next => update(app, id, next));
    let installed = false;
    try {
      await files.prepare(bytes);
      remember(app, path);
      if (!await files.capture(sourceLimit, allowed) || !allowed()) return false;
      installed = await files.publish(bytes.length);
      return installed;
    } finally {
      // Roll back immediately if possible. If this also fails, startup or
      // the next recovery pass owns the record and the captured bytes.
      if (!installed) {
        const saved = pending(app).find(item => item.id === id);
        if (saved) await finish(app, saved, bytes, cleanupLimit);
      }
    }
  });
}
