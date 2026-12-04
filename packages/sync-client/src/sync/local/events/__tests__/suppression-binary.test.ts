import { describe, expect } from "vitest";
import { it } from "../../../../test-support/memory/store-test";
import { encodeUtf8, hashBytes } from "../../../content/content";
import { SyncEventGate } from "../../../vault/event-gate";
import { createRecorder, decryptPendingMetadata } from "./helpers";

describe("SyncEventRecorder suppression and binary files", () => {
  it("ignores suppressed paths", async ({ store }) => {
    const gate = new SyncEventGate();
    const recorder = createRecorder(store, { eventGate: gate });

    await gate.suppressPaths(["Folder/file.md"], async () => {
      await recorder.recordUpsert("Folder/file.md", encodeUtf8("ignored"));
    });

    expect(await store.getEntryByPath("Folder/file.md")).toBeNull();
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("tracks binary attachments with the same blob hash flow", async ({ store }) => {
    const recorder = createRecorder(store);
    const imageBytes = new Uint8Array([0, 255, 1, 2, 3, 4]);

    await recorder.recordUpsert("Attachments/image.png", imageBytes);

    const entry = await store.getEntryByPath("Attachments/image.png");
    const pending = entry ? await store.getDirtyEntryMutation(entry.entryId) : null;
    const expectedHash = await hashBytes(imageBytes);

    expect(entry?.hash).toBe(expectedHash);
    expect(pending?.blobId).toEqual(expect.any(String));
    expect(pending?.hash).toBe(expectedHash);
    await expect(decryptPendingMetadata(pending)).resolves.toEqual({
      path: "Attachments/image.png",
      hash: expectedHash,
    });
  });
});
