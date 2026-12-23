import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import {
  apiRequest,
  initializeCoordinatorState,
  issueSyncToken,
  signUpAndCreateVault,
} from "../helpers/api";
import { testId } from "../helpers/uuid";

describe("retired v2 blob routes", () => {
  it("returns 404 unknown route for PUT and GET /v1/vaults/:vaultId/blobs/:blobId and leaves vault state unchanged", async () => {
    const primary = await signUpAndCreateVault();
    await initializeCoordinatorState(primary.vaultId);
    const token = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("blob-device"),
    );
    const blobId = crypto.randomUUID();
    const payload = new TextEncoder().encode("retired v2 blob payload");

    const put = await apiRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token.token}`,
          "x-blob-size": String(payload.byteLength),
        },
        body: payload,
      },
    );
    expect(put.status).toBe(404);
    expect(await put.json()).toEqual({ error: "not_found", message: "unknown route" });

    const get = await apiRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`,
      {
        headers: {
          authorization: `Bearer ${token.token}`,
        },
      },
    );
    expect(get.status).toBe(404);
    expect(await get.json()).toEqual({ error: "not_found", message: "unknown route" });

    expect(await env.SYNC_BLOBS.head(`${primary.vaultId}/${blobId}`)).toBeNull();
    const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
    const [state] = await runInDurableObject(stub, async (_instance, storage) =>
      storage.storage.sql
        .exec("SELECT storage_used_bytes FROM coordinator_state WHERE id = 1")
        .toArray(),
    );
    expect(state).toMatchObject({ storage_used_bytes: 0 });
  });
});
