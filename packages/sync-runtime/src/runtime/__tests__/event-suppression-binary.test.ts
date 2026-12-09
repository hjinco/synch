import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncEventGate } from "../../vault/event-gate";
import { decryptPendingMetadata } from "../../test-support/fixtures/sync";
import { createRecorder } from "./event-helpers";

describe("local event suppression and binary files", () => {
  it("ignores suppressed paths", async ({ store }) => {
    const gate = new SyncEventGate();
    const recorder = createRecorder(store, { eventGate: gate });

    const release = gate.holdPaths(["Folder/file.md"]);
    try {
      await recorder.edit("Folder/file.md", encodeUtf8("ignored"));
    } finally {
      release();
    }

    expect(await store.getEntryByPath("Folder/file.md")).toBeNull();
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("tracks binary attachments with the same blob hash flow", async ({ store }) => {
    const recorder = createRecorder(store);
    const imageBytes = new Uint8Array([0, 255, 1, 2, 3, 4]);

    await recorder.edit("Attachments/image.png", imageBytes);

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
