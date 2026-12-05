import { expect } from "vitest";
import type { SyncEngineContract } from "../contracts/engine";

function assertSameValue<T>(decoded: unknown, original: T): asserts decoded is T {
  expect(decoded).toStrictEqual(original);
}

function copy<T>(value: T): T {
  const decoded: unknown = JSON.parse(JSON.stringify(value));
  assertSameValue(decoded, value);
  return decoded;
}

// Run the actual runtime against copied arguments and results. Explicit
// forwarding also catches dependencies on implementation-only properties.
export function withJsonBoundary(engine: SyncEngineContract): SyncEngineContract {
  return {
    updateRules: rules => engine.updateRules(copy(rules)),
    selectPath: (path, deleted) => copy(engine.selectPath(path, deleted)),
    planLocalChange: input => copy(engine.planLocalChange(copy(input))),
    restoreScanBaselines: (excluded, entries) => copy(engine.restoreScanBaselines(copy(excluded), copy(entries))),
    filesToHash: files => copy(engine.filesToHash(copy(files))),
    planReconcile: input => copy(engine.planReconcile(copy(input))),
    selectManifest: entries => copy(engine.selectManifest(copy(entries))),
    planPull: input => copy(engine.planPull(copy(input))),
    groupPull: keys => copy(engine.groupPull(copy(keys))),
    planConflict: input => copy(engine.planConflict(copy(input))),
    mergeText: (base, local, remote) => copy(engine.mergeText(base, local, remote)),
    planPush: input => copy(engine.planPush(copy(input))),
    planUpload: input => copy(engine.planUpload(copy(input))),
    pushBatchSize: input => copy(engine.pushBatchSize(copy(input))),
    planRejection: input => copy(engine.planRejection(copy(input))),
    checkpoint: input => copy(engine.checkpoint(copy(input))),
    dispatch: event => copy(engine.dispatch(copy(event))),
    status: () => copy(engine.status()),
    localChange: deferred => copy(engine.localChange(deferred)),
    beginBatch: generation => copy(engine.beginBatch(generation)),
    advanceBatch: (generation, result) => copy(engine.advanceBatch(generation, copy(result))),
    planRetry: input => copy(engine.planRetry(copy(input))),
    dispose: () => engine.dispose(),
  };
}
