import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { testFile } from "../../test-support/fixtures/sync";
import {
  collectConflicts,
  conflictTimestamp,
  createPullService,
  createVaultAdapter,
  servePage,
  type PullConflictSummary,
} from "../../test-support/scenarios/pull";
import { SyncStateChangedError } from "../../errors";

const sharedPath = "Folder/shared.md";
const conflictPath = "Folder/shared.sync-conflict-20260422-101112.md";

describe("Pull path conflicts", () => {
  it("ignores remote conflict copies and preserves the local copy in the same window", async ({ store }) => {
    const adapter = createVaultAdapter();
    const { session, blobClient } = await servePage(3, [
      { ...testFile("d", conflictPath), cursor: 1, body: "named like a copy" },
      { ...testFile("a", sharedPath), cursor: 2, body: "first" },
      { ...testFile("b", sharedPath), cursor: 3, body: "second" },
    ]);
    const conflicts: PullConflictSummary[] = [];
    await createPullService(store, adapter, {
      blobClient,
      now: conflictTimestamp,
      onConflict: collectConflicts(conflicts),
    }).pullOnce(session);
    expect(conflicts).toEqual([
      { entryId: "entry-b", reason: "remote_path_collision", originalPath: sharedPath, conflictPath },
    ]);
    expect(adapter.text(sharedPath)).toBe("first");
    expect(adapter.text(conflictPath)).toBe("second");
    expect(adapter.text(conflictPath.replace(".md", "-2.md"))).toBeNull();
  });

  it("names the same conflict copy when a window is planned again", async ({ store }) => {
    const adapter = createVaultAdapter();
    const { session, blobClient } = await servePage(2, [
      { ...testFile("a", sharedPath), cursor: 1, body: "first" },
      { ...testFile("b", sharedPath), cursor: 2, body: "second" },
    ]);
    const download = blobClient.downloadBlob.bind(blobClient);
    let interrupted = false;
    blobClient.downloadBlob = async (...args) => {
      if (!interrupted) {
        interrupted = true;
        throw new SyncStateChangedError();
      }
      return await download(...args);
    };
    await createPullService(store, adapter, { blobClient, now: conflictTimestamp }).pullOnce(session);
    expect(interrupted).toBe(true);
    expect(adapter.text(sharedPath)).toBe("first");
    expect(adapter.text(conflictPath)).toBe("second");
  });
});
