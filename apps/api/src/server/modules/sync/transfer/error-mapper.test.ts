import { describe, expect, it } from "vitest";

import { BlobTransferApplicationError } from "./errors";
import { mapBlobTransferApplicationError } from "./error-mapper";

describe("mapBlobTransferApplicationError", () => {
  it("reports a paused upload as sync_paused", async () => {
    const response = mapBlobTransferApplicationError(
      new BlobTransferApplicationError("coordinator_stage_rejected", {
        reason: "sync_paused",
        message: "vault sync is temporarily paused for repair",
      }),
    );

    expect(response?.status).toBe(503);
    await expect(response?.json()).resolves.toEqual({
      error: "sync_paused",
      message: "vault sync is temporarily paused for repair",
    });
  });

  it("maps coordinator error codes when the stage body has no reason", async () => {
    const response = mapBlobTransferApplicationError(
      new BlobTransferApplicationError("coordinator_stage_rejected", {
        error: "forbidden",
      }),
    );

    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toMatchObject({ error: "forbidden" });
  });

  it("keeps domain staging rejections on their public status and reason", async () => {
    const response = mapBlobTransferApplicationError(
      new BlobTransferApplicationError("coordinator_stage_rejected", {
        reason: "quota_exceeded",
      }),
    );

    expect(response?.status).toBe(413);
    await expect(response?.json()).resolves.toMatchObject({
      error: "quota_exceeded",
      reason: "quota_exceeded",
    });
  });

  it("does not treat unknown staging reasons as client errors", async () => {
    const response = mapBlobTransferApplicationError(
      new BlobTransferApplicationError("coordinator_stage_rejected", {
        reason: "unexpected_coordinator_failure",
      }),
    );

    expect(response?.status).toBe(500);
    await expect(response?.json()).resolves.toMatchObject({ error: "internal_error" });
  });
});
