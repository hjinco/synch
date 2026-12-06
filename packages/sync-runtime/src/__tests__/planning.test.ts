import { wasmRuntime } from "../wasm/runtime";
import { filesToHash, planReconcile } from "../local/reconcile/plan";
import { groupPullByResources, planPull } from "../pull/planning/plan";
import { mergeText3 } from "../conflict/text-merge";
import { planConflict } from "../conflict/resolution";
import { planLocalChange } from "../local/reconcile/local";
import { planPush, planRejection, planUpload } from "../push/planning/plan";
import { pushBatchSize } from "../push/planning/batch";
import { restoreScanBaselines } from "../local/reconcile/baselines";
import { selectManifest } from "../pull/planning/ownership";
import type { VaultPathPolicyRules } from "../rules/types";
import { copyPathRules, selectPath } from "../rules/vault-path-policy";
import { expect, it } from "vitest";
import cases from "../../fixtures/decisions.json";

const entry = { entryId: "a", path: "a.md", blobId: "b", hash: "h", deleted: false, updatedAt: 10 };
const local = { ...entry, localMtime: 10, localSize: 5 };
const base = { ...entry, revision: 1 };
const mutation = { op: "upsert" as const, baseRevision: 1, blobId: "b", baseBlobId: "b", hash: "h", baseHash: "h" };

it.each(cases.reconcile)("reconciles a rename", ({ input, expected }) => {
  expect(planReconcile(input)).toEqual(expected);
});

it.each(cases.pullWindows)("plans dependent destinations $input", ({ input, expected }) => {
  expect(planPull(input)).toEqual(expected);
});

it.each(cases.pushSelection)("waits for an in-flight priority owner", ({ input, expected }) => {
  expect(planPush(input)).toEqual(expected);
});

it.each(cases.pushBatches)("sizes a push batch $input", ({ input, expected }) => {
  expect(pushBatchSize(input)).toBe(expected);
});

it.each(cases.cursors)("checkpoints contiguous acknowledgements $accepted", ({ current, accepted, expected }) => {
  const { PushRun } = wasmRuntime();
  const run = new PushRun(BigInt(current));
  try {
    run.accepted(JSON.stringify(accepted.map(cursor => ({ entryId: String(cursor), cursor, deleted: false }))));
    expect(JSON.parse(run.finish())).toMatchObject({
      checkpoint: expected.cursor, shouldPullAfterPush: expected.needsPull,
    });
  } finally {
    run.free();
  }
});

it.each(cases.merges)("merges $local and $remote", ({ base, local, remote, expected }) => {
  expect(mergeText3(base, local, remote)).toEqual(expected);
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
  let snapshot = copyPathRules(rules);
  expect(selectPath("Private/a.md", snapshot).excludedByDevice).toBe(true);
  expect(selectPath(".settings/app.json", snapshot)).toMatchObject({ managedConfig: true, included: true });
  rules.fileRules.excludedFolders.length = 0;
  rules.vaultConfigRules.enabled = false;
  expect(selectPath("Private/a.md", snapshot).excludedByDevice).toBe(true);
  expect(selectPath(".settings/app.json", snapshot).included).toBe(true);
  snapshot = copyPathRules(rules);
  expect(selectPath(".settings/app.json", snapshot).included).toBe(false);
  expect(selectPath("Private/a.md", snapshot).included).toBe(true);
});

it("keeps a matching local edit when its pending delete must be replaced", () => {
  const change = {
    kind: "upsert" as const, source: "edit" as const, path: entry.path, hash: entry.hash,
    stat: { mtime: 11, size: 5 }, existing: local, base, pending: null,
  };
  expect(planLocalChange(change)).toEqual({ kind: "refresh", local: { ...local, localMtime: 11 } });
  expect(planLocalChange({ ...change, pending: { op: "delete", hash: null } }))
    .toEqual({ kind: "upsert", requireBaseBlob: true });
  expect(planLocalChange({ kind: "delete", path: entry.path, base, now: 20 }))
    .toMatchObject({ kind: "delete", deletion: { local: { deleted: true, updatedAt: 20 } } });
  expect(planLocalChange({ kind: "delete", path: entry.path, base: null, now: 20 }))
    .toEqual({ kind: "forget" });
});

it("restores excluded changes and hashes only files whose evidence changed", () => {
  const file = { path: entry.path, mtime: 10, size: 5, existing: local, pendingDelete: false };
  const changed = { ...file, path: "renamed.md" };
  expect(filesToHash([file, changed])).toEqual([changed]);
  expect(restoreScanBaselines([{ entryId: "a", remote: base, local }], []))
    .toMatchObject([{ entryId: "a", clearDirty: true, local: { path: entry.path, localMtime: null } }]);
});

it("groups transitive path dependencies and selects the newest managed owner", () => {
  expect(groupPullByResources([["a"], ["b"], ["a", "c"], ["c"]])).toEqual([[0, 2, 3], [1]]);
  const winner = {
    path: "config", entryId: "b", updatedSeq: 2, managedLive: true, applied: false, contextOnly: true,
  };
  expect(selectManifest([
    winner,
    { ...winner, entryId: "a", updatedSeq: 1 },
    { ...winner, entryId: "c", updatedSeq: 3, managedLive: false, contextOnly: false },
    { ...winner, path: "other", contextOnly: false },
  ])).toEqual(["ignore", "supersede", "supersede", "inspect"]);
  expect(selectManifest([{ ...winner, applied: true }, { ...winner, entryId: "a", contextOnly: false }]))
    .toEqual(["ignore", "supersede"]);
});

it("verifies matching disk content and respects the fallback policy after a failed merge", () => {
  const pending = { entryId: "a", op: "upsert" as const, path: "a.md", hash: "h" };
  const incoming = { entryId: "a", path: "a.md", deleted: false, hash: "h", finalPath: "a.md" };
  expect(planConflict({ kind: "incoming", pending, incoming })).toBe("verify-file");
  expect(planConflict({ kind: "incoming", pending, incoming: { ...incoming, finalPath: "b.md" } })).toBe("merge");
  expect(planConflict({ kind: "incoming", pending: { ...pending, entryId: "b" }, incoming })).toBe("merge");
  expect(planConflict({
    kind: "incoming", pending: { ...pending, op: "delete", hash: null },
    incoming: { ...incoming, deleted: true, hash: null, finalPath: null },
  })).toBe("accept");
  expect(planConflict({ kind: "unmerged", op: "upsert", policy: "conflict-copy" })).toBe("copy");
  expect(planConflict({ kind: "unmerged", op: "upsert", policy: "prefer-remote" })).toBe("discard");
  expect(planConflict({ kind: "unmerged", op: "delete", policy: "conflict-copy" })).toBe("discard");
});

it("replaces a missing base and distinguishes stale revisions", () => {
  expect(planUpload({ mutation, path: "a.md", local, stat: { mtime: 10, size: 5 }, oversized: true }))
    .toEqual({ reuseBase: true, blockOversized: true });
  expect(planRejection({ mutation, code: "blob_not_found", expected: null, received: null }))
    .toEqual({ action: "replace-base", forgetBlob: true });
  expect(planRejection({ mutation, code: "stale_revision", expected: 2, received: 1 }))
    .toEqual({ action: "stale", forgetBlob: false });
});

it("keeps deferred sequences and concurrent cursor advances above 32 bits", () => {
  const end = Number.MAX_SAFE_INTEGER;
  const { PullRun, PushRun } = wasmRuntime();
  const pull = new PullRun(BigInt(end - 3), 1, false);
  const push = new PushRun(BigInt(end - 3));
  try {
    expect(pull.page(BigInt(end), false, 1)).toBe("apply");
    expect(pull.applied(JSON.stringify({
      window: [end], deferred: [end],
      totals: { entriesApplied: 0, filesWritten: 0, filesDeleted: 0, conflictsCreated: 0 },
    }))).toBe(BigInt(end - 1));
    expect(pull.needsFinalCursor()).toBe(true);
    expect(JSON.parse(pull.finish(BigInt(end))).cursor).toBe(end);
    push.accepted(JSON.stringify([end, end - 2].map(cursor => ({ entryId: String(cursor), cursor, deleted: false }))));
    expect(JSON.parse(push.finish())).toMatchObject({
      cursor: end, checkpoint: end - 2, shouldPullAfterPush: true,
    });
  } finally {
    pull.free();
    push.free();
  }
});

it("keeps resource groups in first-seen order after joining earlier groups", () => {
  expect(groupPullByResources([["a"], [], ["b"], ["b", "a"], ["c"], ["c"]]))
    .toEqual([[0, 2, 3], [1], [4, 5]]);
});
