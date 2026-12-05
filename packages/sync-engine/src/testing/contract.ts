import { beforeEach, expect, it } from "vitest";
import type { SyncEngineContract } from "../contracts/engine";
import type { VaultPathPolicyRules } from "../contracts/rules";
import cases from "./decisions.json";

const entry = { entryId: "a", path: "a.md", blobId: "b", hash: "h", deleted: false, updatedAt: 10 };
const local = { ...entry, localMtime: 10, localSize: 5 };
const base = { ...entry, revision: 1 };
const mutation = { op: "upsert" as const, baseRevision: 1, blobId: "b", baseBlobId: "b", hash: "h", baseHash: "h" };
const pushed = { kind: "push" as const, hasMore: false, shouldPullAfterPush: false, stopReason: null };

/** Register inside a Vitest describe block. Each case owns a fresh engine. */
export function runEngineTests(create: () => SyncEngineContract | Promise<SyncEngineContract>) {
  let engine: SyncEngineContract;
  beforeEach(async () => {
    const instance = await create();
    engine = instance;
    return () => instance.dispose();
  });

  it.each(cases.reconcile)("reconciles a rename", ({ input, expected }) => {
    expect(engine.planReconcile(input)).toEqual(expected);
  });

  it.each(cases.pullWindows)("plans dependent destinations $input", ({ input, expected }) => {
    expect(engine.planPull(input)).toEqual(expected);
  });

  it.each(cases.pushSelection)("waits for an in-flight priority owner", ({ input, expected }) => {
    expect(engine.planPush(input)).toEqual(expected);
  });

  it.each(cases.pushBatches)("sizes a push batch $input", ({ input, expected }) => {
    expect(engine.pushBatchSize(input)).toBe(expected);
  });

  it.each(cases.cursors)("checkpoints contiguous acknowledgements $accepted", ({ current, accepted, expected }) => {
    expect(engine.checkpoint({ kind: "push", current, accepted })).toEqual(expected);
  });

  it.each(cases.merges)("merges $local and $remote", ({ base, local, remote, expected }) => {
    expect(engine.mergeText(base, local, remote)).toEqual(expected);
  });

  it("applies changed device rules and a custom configuration directory", () => {
    const rules: VaultPathPolicyRules = {
      configDir: ".settings",
      fileRules: {
        includeImages: true, includeAudio: true, includeVideos: true, includePdf: true,
        includeOtherFiles: false, excludedFolders: ["Private"], includedHiddenFolders: [],
      },
      vaultConfigRules: {
        enabled: true, mainSettings: true, appearance: true, themesAndSnippets: true, hotkeys: true,
        corePluginList: true, corePluginData: true, communityPluginList: false,
        communityPluginFiles: false, communityPluginData: false,
      },
    };
    engine.updateRules(rules);
    expect(engine.selectPath("Private/a.md", false).excludedByDevice).toBe(true);
    expect(engine.selectPath(".settings/app.json", false)).toMatchObject({ managedConfig: true, included: true });
    rules.fileRules.excludedFolders.length = 0;
    rules.vaultConfigRules.enabled = false;
    expect(engine.selectPath("Private/a.md", false).excludedByDevice).toBe(true);
    expect(engine.selectPath(".settings/app.json", false).included).toBe(true);
    engine.updateRules(rules);
    expect(engine.selectPath(".settings/app.json", false).included).toBe(false);
    expect(engine.selectPath("Private/a.md", false).included).toBe(true);
  });

  it("keeps a matching local edit when its pending delete must be replaced", () => {
    const change = {
      kind: "upsert" as const, source: "edit" as const, path: entry.path, hash: entry.hash,
      stat: { mtime: 11, size: 5 }, existing: local, base, pending: null,
    };
    expect(engine.planLocalChange(change)).toEqual({ kind: "refresh", local: { ...local, localMtime: 11 } });
    expect(engine.planLocalChange({ ...change, pending: { op: "delete", hash: null } }))
      .toEqual({ kind: "upsert", requireBaseBlob: true });
    expect(engine.planLocalChange({ kind: "delete", path: entry.path, base, now: 20 }))
      .toMatchObject({ kind: "delete", deletion: { local: { deleted: true, updatedAt: 20 } } });
    expect(engine.planLocalChange({ kind: "delete", path: entry.path, base: null, now: 20 }))
      .toEqual({ kind: "forget" });
  });

  it("restores excluded changes and hashes only files whose evidence changed", () => {
    const file = { path: entry.path, mtime: 10, size: 5, existing: local, pendingDelete: false };
    const changed = { ...file, path: "renamed.md" };
    expect(engine.filesToHash([file, changed])).toEqual([changed]);
    expect(engine.restoreScanBaselines([{ entryId: "a", remote: base, local }], []))
      .toMatchObject([{ entryId: "a", clearDirty: true, local: { path: entry.path, localMtime: null } }]);
  });

  it("groups transitive path dependencies and selects the newest managed owner", () => {
    expect(engine.groupPull([["a"], ["b"], ["a", "c"], ["c"]])).toEqual([[0, 2, 3], [1]]);
    const winner = {
      path: "config", entryId: "b", updatedSeq: 2, managedLive: true, applied: false, contextOnly: true,
    };
    expect(engine.selectManifest([
      winner,
      { ...winner, entryId: "a", updatedSeq: 1 },
      { ...winner, entryId: "c", updatedSeq: 3, managedLive: false, contextOnly: false },
      { ...winner, path: "other", contextOnly: false },
    ])).toEqual(["ignore", "supersede", "supersede", "inspect"]);
    expect(engine.selectManifest([{ ...winner, applied: true }, { ...winner, entryId: "a", contextOnly: false }]))
      .toEqual(["ignore", "supersede"]);
  });

  it("verifies matching disk content and respects the fallback policy after a failed merge", () => {
    const pending = { entryId: "a", op: "upsert" as const, path: "a.md", hash: "h" };
    const incoming = { entryId: "a", path: "a.md", deleted: false, hash: "h", finalPath: "a.md" };
    expect(engine.planConflict({ kind: "incoming", pending, incoming })).toBe("verify-file");
    expect(engine.planConflict({ kind: "incoming", pending, incoming: { ...incoming, finalPath: "b.md" } })).toBe("merge");
    expect(engine.planConflict({ kind: "incoming", pending: { ...pending, entryId: "b" }, incoming })).toBe("merge");
    expect(engine.planConflict({
      kind: "incoming", pending: { ...pending, op: "delete", hash: null },
      incoming: { ...incoming, deleted: true, hash: null, finalPath: null },
    })).toBe("accept");
    expect(engine.planConflict({ kind: "unmerged", op: "upsert", policy: "conflict-copy" })).toBe("copy");
    expect(engine.planConflict({ kind: "unmerged", op: "upsert", policy: "prefer-remote" })).toBe("discard");
    expect(engine.planConflict({ kind: "unmerged", op: "delete", policy: "conflict-copy" })).toBe("discard");
  });

  it("replaces a missing base and distinguishes stale revisions", () => {
    expect(engine.planUpload({ mutation, path: "a.md", local, stat: { mtime: 10, size: 5 }, oversized: true }))
      .toEqual({ reuseBase: true, blockOversized: true });
    expect(engine.planRejection({ mutation, code: "blob_not_found", expected: null, received: null }))
      .toEqual({ action: "replace-base", forgetBlob: true });
    expect(engine.planRejection({ mutation, code: "stale_revision", expected: 2, received: 1 }))
      .toEqual({ action: "stale", forgetBlob: false });
  });

  it("stops before the earliest deferred sequence and never rewinds a saved cursor", () => {
    const input = { kind: "pull" as const, current: 4, window: [5, 8, 9], deferred: [9, 8], target: 12 };
    expect(engine.checkpoint(input)).toEqual({ cursor: 7, needsPull: true });
    expect(engine.checkpoint({ ...input, current: 10 }).cursor).toBe(10);
    expect(engine.checkpoint({ ...input, deferred: [], target: null }).cursor).toBe(9);
    expect(engine.checkpoint({ ...input, deferred: [] }).cursor).toBe(12);
  });

  it("keeps new notifications separate and retries only unfinished work", () => {
    engine.dispatch("start");
    const { generation } = engine.status();
    engine.dispatch({ kind: "queue", work: "both" });
    expect(engine.beginBatch(generation)).toEqual({ kind: "pull" });
    expect(engine.advanceBatch(generation, { kind: "pull" })).toEqual({ kind: "push", priorityEntryIds: [] });
    engine.dispatch({ kind: "requeue", priority: ["owner"] });
    expect(engine.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: ["owner"] });
    engine.dispatch({ kind: "queue", work: "pull" });
    expect(engine.advanceBatch(generation, pushed)).toBeNull();
    expect(engine.status().pendingPull).toBe(true);
  });

  it("ignores completions from a stopped session", () => {
    engine.dispatch("start");
    const oldRun = engine.status().generation;
    engine.dispatch("stop");
    engine.dispatch("start");
    engine.dispatch({ kind: "queue", work: "push" });
    const { generation } = engine.status();
    expect(engine.beginBatch(oldRun)).toBeNull();
    expect(engine.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
    expect(engine.advanceBatch(oldRun, { ...pushed, hasMore: true, shouldPullAfterPush: true })).toBeNull();
    engine.dispatch({ kind: "requeue", priority: null });
    expect(engine.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
    expect(engine.status().pendingPush).toBe(false);
  });

  it("keeps a follow-up pull in the current batch while another push waits", () => {
    engine.dispatch("start");
    const { generation } = engine.status();
    expect(engine.localChange(true)).toBe("queue");
    expect(engine.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
    expect(engine.advanceBatch(generation, { ...pushed, hasMore: true, shouldPullAfterPush: true }))
      .toEqual({ kind: "pull" });
    expect(engine.status().pendingPush).toBe(true);
  });

  it("reports a terminal quota error before starting more work", () => {
    engine.dispatch("start");
    const { generation } = engine.status();
    expect(engine.beginBatch(generation)).toBeNull();
    engine.dispatch({ kind: "queue", work: "push" });
    expect(engine.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
    expect(engine.advanceBatch(generation, { ...pushed, stopReason: "storage_quota_exceeded" }))
      .toEqual({ kind: "stop", reason: "storage_quota_exceeded" });
  });

  it("resets sync retries independently of reconnect attempts", () => {
    const retry = { kind: "sync" as const, baseMs: 100, maxMs: 500 };
    expect(engine.planRetry(retry)).toEqual({ attempt: 1, delayMs: 100 });
    expect(engine.planRetry({ ...retry, kind: "reconnect", attempts: 4 }).delayMs).toBe(500);
    expect(engine.planRetry(retry)).toEqual({ attempt: 2, delayMs: 200 });
    engine.dispatch("reset-retry");
    expect(engine.planRetry(retry).attempt).toBe(1);
  });
}
