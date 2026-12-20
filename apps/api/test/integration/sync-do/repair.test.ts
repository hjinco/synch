import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { createManagedApp } from "../../../src/deploy/targets/cloudflare-managed/worker";
import { apiRequest, issueSyncToken, signUpAndCreateVault } from "../../helpers/api";
import { createAuthorizedSyncSession, uploadBlob } from "./helpers";
import { expectCiphertext, json, mutation, plan, transferClient } from "../../helpers/v3-client";

const ADMIN_TOKEN = "integration-admin-token";

describe("admin sync repair integration", () => {
  it("repairs an unreferenced stale staged blob through the admin API", async () => {
    const primary = await signUpAndCreateVault();
    const syncToken = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("repair-device"),
    );
    const blobId = crypto.randomUUID();
    await uploadBlob(primary.vaultId, syncToken.token, blobId, "stale blob");

    const now = Date.now();
    const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE blobs SET created_at = ?, last_uploaded_at = ?, delete_after = ? WHERE blob_id = unhex(?, '-')",
        now - 2 * 60 * 60 * 1000,
        now - 2 * 60 * 60 * 1000,
        now - 60 * 60 * 1000,
        blobId,
      );
      state.storage.sql.exec(
        "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
        now - 60 * 60 * 1000,
        `staged blob ${blobId} remained staged for at least one hour`,
      );
    });

    const pausedToken = await apiRequest("/v1/sync/token", {
      method: "POST",
      headers: { cookie: primary.sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ vaultId: primary.vaultId, localVaultId: testId("repair-device") }),
    });
    expect(pausedToken.status).toBe(503);
    expect(await pausedToken.json()).toMatchObject({ error: "sync_paused" });

    const repaired = await adminRepairRequest(primary.vaultId);
    const body = (await repaired.json()) as {
      status: string;
      deletedStagedBlobCount: number;
      remainingStaleStagedBlobCount: number;
    };

    expect(repaired.status).toBe(200);
    expect(body).toMatchObject({
      status: "repaired",
      deletedStagedBlobCount: 1,
      remainingStaleStagedBlobCount: 0,
    });

    const missing = await apiRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`,
      { headers: { authorization: `Bearer ${syncToken.token}` } },
    );
    expect(missing.status).toBe(404);

    const state = await runInDurableObject(stub, async (_instance, durableState) => ({
      pause:
        durableState.storage.sql
          .exec<{ sync_paused_at: number | null }>(
            "SELECT sync_paused_at FROM coordinator_state WHERE id = 1",
          )
          .toArray()[0]?.sync_paused_at ?? null,
      blob: durableState.storage.sql
        .exec<{ blob_id: string }>(
          "SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')",
          blobId,
        )
        .toArray()[0],
    }));
    expect(state.pause).toBeNull();
    expect(state.blob).toBeUndefined();
    const renewed = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("repair-device"),
    );
    await uploadBlob(primary.vaultId, renewed.token, blobId, "retry after repair");
    const downloaded = await apiRequest(`/v1/vaults/${primary.vaultId}/blobs/${blobId}`, {
      headers: { authorization: `Bearer ${renewed.token}` },
    });
    expect(await downloaded.text()).toBe("retry after repair");
  });
});

async function adminRepairRequest(vaultId: string): Promise<Response> {
  return adminRequest(vaultId, "sync-repair");
}

async function adminRequest(vaultId: string, action: string, reason?: string): Promise<Response> {
  const origin = process.env.BETTER_AUTH_URL ?? "http://localhost";
  const url = new URL(`/admin/v1/vaults/${encodeURIComponent(vaultId)}/${action}`, origin);
  const request = new Request(url, {
    method: action === "sync-state" ? "GET" : "POST",
    body: reason ? JSON.stringify({ reason }) : undefined,
    headers: {
      "content-type": "application/json",
      origin: url.origin,
      referer: `${url.origin}/`,
      authorization: `Bearer ${ADMIN_TOKEN}`,
    },
  });

  return await createManagedApp({ ...env, ADMIN_TOKEN } as typeof env, request).fetch(request);
}

describe("admin sync pause integration", () => {
  it("blocks socket reconnects and blob transfers until resume, preserving stored ciphertext", async () => {
    const primary = await signUpAndCreateVault();
    const token = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("pause-device"),
    );
    const blobId = crypto.randomUUID();
    await uploadBlob(primary.vaultId, token.token, blobId, "keep this ciphertext");
    const headers = { authorization: `Bearer ${token.token}` };
    const socketUrl = `/v1/vaults/${primary.vaultId}/socket`;
    const opened = await apiRequest(socketUrl, { headers: { ...headers, upgrade: "websocket" } });
    expect(opened.status).toBe(101);
    const socket = opened.webSocket!;
    socket.accept();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    const paused = await adminRequest(primary.vaultId, "sync-pause", "excessive requests");
    expect(paused.status).toBe(200);
    const pauseState = await paused.json();
    expect(pauseState).toMatchObject({ syncPause: { reason: "manual: excessive requests" } });
    const close = await closed;
    expect(close.code).toBe(1013);
    expect(close.reason).toBe("sync paused for vault repair");
    expect(await (await adminRequest(primary.vaultId, "sync-state")).json()).toEqual(pauseState);
    expect(await (await adminRequest(primary.vaultId, "sync-pause", "retry")).json()).toEqual(
      pauseState,
    );
    expect((await adminRepairRequest(primary.vaultId)).status).toBe(409);

    const blockedUrl = `/v1/vaults/${primary.vaultId}/blobs/${crypto.randomUUID()}`;
    const blobUrl = `/v1/vaults/${primary.vaultId}/blobs/${blobId}`;
    const requests: [string, RequestInit][] = [
      [socketUrl, { headers: { ...headers, upgrade: "websocket" } }],
      [blobUrl, { headers }],
      [blockedUrl, { method: "PUT", headers: { ...headers, "x-blob-size": "1" }, body: "x" }],
    ];
    for (const [url, init] of requests) {
      const response = await apiRequest(url, init);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "sync_paused" });
    }

    expect(await (await adminRequest(primary.vaultId, "sync-resume")).json()).toEqual({
      syncPause: null,
    });
    expect((await apiRequest(blockedUrl, { headers })).status).toBe(404);
    const downloaded = await apiRequest(blobUrl, { headers });
    expect(await downloaded.text()).toBe("keep this ciphertext");
    await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("pause-device"));
  });
});

it("allows an authorized explicit restart but never resumes through automatic token refresh", async () => {
  const owner = await signUpAndCreateVault();
  const other = await signUpAndCreateVault();
  const token = await issueSyncToken(owner.sessionCookie, owner.vaultId, testId("restart-device"));
  await uploadBlob(owner.vaultId, token.token, crypto.randomUUID(), "preserve");
  expect((await adminRequest(owner.vaultId, "sync-pause", "manual restart test")).status).toBe(200);
  const requestToken = (cookie: string, resumeSync?: boolean) =>
    apiRequest("/v1/sync/token", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        vaultId: owner.vaultId,
        localVaultId: testId("restart-device"),
        ...(resumeSync ? { resumeSync } : {}),
      }),
    });
  const refresh = await requestToken(owner.sessionCookie);
  expect(refresh.status).toBe(503);
  expect(await refresh.json()).toMatchObject({ error: "sync_paused" });
  expect(await (await adminRequest(owner.vaultId, "sync-state")).json()).toMatchObject({
    syncPause: { reason: "manual: manual restart test" },
  });
  expect((await requestToken(other.sessionCookie, true)).status).toBe(403);
  expect(await (await adminRequest(owner.vaultId, "sync-state")).json()).toMatchObject({
    syncPause: { reason: "manual: manual restart test" },
  });
  expect((await requestToken(owner.sessionCookie, true)).status).toBe(200);
  expect(await (await adminRequest(owner.vaultId, "sync-state")).json()).toEqual({
    syncPause: null,
  });

  const stub = env.SYNC_COORDINATOR.getByName(owner.vaultId);
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE coordinator_state SET sync_paused_at = 1, sync_pause_reason = 'repair required' WHERE id = 1",
    );
  });
  const repair = await requestToken(owner.sessionCookie, true);
  expect(repair.status).toBe(503);
  expect(await repair.json()).toMatchObject({ error: "sync_paused" });
  expect(await (await adminRequest(owner.vaultId, "sync-state")).json()).toMatchObject({
    syncPause: { reason: "repair required" },
  });
});

it("holds v3 sync during an incident until operator resume, without disturbing other vaults", async () => {
  const { primary, stub, session, token } = await createAuthorizedSyncSession(
    testId("incident-device"),
  );
  const { sessionCookie, vaultId } = primary;
  const client = transferClient(apiRequest, token.token);
  const file = plan();
  const pending = plan();
  await json(client.begin(file));
  const commit = (input: typeof file) =>
    runInDurableObject(stub, (instance) =>
      instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: input.mutationId,
        mutations: [
          {
            ...mutation(input),
            op: "upsert",
            contentRef: { rootKind: "block", rootId: input.root.blobId },
          },
        ],
      }),
    );
  expect((await commit(file)).message).toMatchObject({ cursor: 1, results: [{ revision: 1 }] });
  await json(client.begin(pending));
  const opened = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
    headers: { authorization: "Bearer " + token.token, upgrade: "websocket" },
  });
  expect(opened.status).toBe(101);
  const socket = opened.webSocket!;
  socket.accept();
  const closed = new Promise<CloseEvent>((resolve) =>
    socket.addEventListener("close", resolve, { once: true }),
  );
  const pause = await adminRequest(vaultId, "sync-pause", "incident: sync rollout");
  expect(pause.status).toBe(200);
  const original = await pause.json();
  expect((await closed).code).toBe(1013);
  const resume = await apiRequest("/v1/sync/token", {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json" },
    body: JSON.stringify({ vaultId, localVaultId: session.localVaultId, resumeSync: true }),
  });
  expect(resume.status).toBe(503);
  expect(await resume.json()).toMatchObject({ error: "sync_paused" });
  expect(await (await adminRequest(vaultId, "sync-state")).json()).toEqual(original);
  for (const request of [
    () => client.begin(plan()),
    () => client.status(pending),
    () => client.direct(file.root.blobId, file.entryId, 1),
  ]) {
    const denied = await request();
    expect(denied.status).toBe(503);
    expect(await denied.json()).toMatchObject({ error: "sync_paused" });
  }
  await expect(commit(pending)).rejects.toMatchObject({ status: 503 });
  await runInDurableObject(stub, async (instance, state) => {
    await expect(
      instance.listEntryVersions(session, {
        type: "list_entry_versions",
        requestId: "versions",
        entryId: file.entryId,
        before: null,
        limit: 5,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(
      state.storage.sql.exec("SELECT current_cursor FROM coordinator_state").one().current_cursor,
    ).toBe(1);
  });
  const other = await createAuthorizedSyncSession(testId("unaffected-device"));
  const active = transferClient(apiRequest, other.token.token);
  expect(await json(active.begin(plan()))).toMatchObject({ phase: "sealed" });

  expect((await adminRequest(vaultId, "sync-resume")).status).toBe(200);
  expect((await commit(pending)).message).toMatchObject({ cursor: 2, results: [{ revision: 1 }] });
  await expectCiphertext(client.direct(file.root.blobId, file.entryId, 1), file.root);
});
