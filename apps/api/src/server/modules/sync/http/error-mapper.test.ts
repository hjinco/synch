import { describe, expect, it } from "vitest";
import { SyncCoordinatorApplicationError } from "../../../engine";
import { sharingDenial } from "../../../engine/domain/access/decisions";
import { mapSyncCoordinatorApplicationError } from "./error-mapper";

describe("mapSyncCoordinatorApplicationError", () => {
  it("includes code, error, and message for sync_paused", async () => {
    const res = mapSyncCoordinatorApplicationError(
      new SyncCoordinatorApplicationError("sync_paused"),
    );
    expect(res?.status).toBe(503);
    expect(await res?.json()).toEqual({
      code: "sync_paused",
      error: "sync_paused",
      message: "vault sync is temporarily paused for repair",
    });
  });

  it("includes code, error, and message for quota_exceeded", async () => {
    const res = mapSyncCoordinatorApplicationError(
      new SyncCoordinatorApplicationError("quota_exceeded", { message: "storage limit reached" }),
    );
    expect(res?.status).toBe(413);
    expect(await res?.json()).toEqual({
      code: "quota_exceeded",
      error: "quota_exceeded",
      reason: "quota_exceeded",
      message: "storage limit reached",
    });
  });

  it("returns code, error, and message from sharingDenial", () => {
    const suspended = sharingDenial(
      new Map([["vault", { key: "vault", minimumVersion: null, expiresAt: 1000 }]]),
      "user-1",
      1,
      500,
    );
    expect(suspended).toEqual({
      code: "sharing_suspended",
      error: "sharing_suspended",
      message: "Shared vault sync is paused until the organization renews Sync Plus",
    });

    const revoked = sharingDenial(
      new Map([["user:user-1", { key: "user:user-1", minimumVersion: 2, expiresAt: 1000 }]]),
      "user-1",
      1,
      500,
    );
    expect(revoked).toEqual({
      code: "vault_access_denied",
      error: "vault_access_denied",
      message: "This sync session is no longer authorized",
    });
  });
});
