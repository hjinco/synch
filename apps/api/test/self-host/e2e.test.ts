import { testId } from "../helpers/uuid";
import {
  createPasswordWrappedRemoteVaultKey,
  unwrapRemoteVaultKeyWithPassword,
} from "../../../../packages/vault-crypto/src/crypto";
import {
  SharingClient,
  SharingManager,
  type StoredKeyReceiver,
} from "../../../../packages/sync-client/src/remote";
import type { HttpClient } from "../../../../packages/sync-client/src/http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/bun/local-disk-object-storage";
import { CoordinatorClient } from "../../src/server/modules/sync";
import {
  signUpAndCreateVault,
  bootServer,
  uploadBlob,
  connectSocket,
  decodeMessage,
  nextMessage,
  sendHello,
  commitFirstEntry,
  requestEntryStates,
  listEntryStates,
} from "./harness";

class SlowDeleteDisk extends LocalDiskBlobObjectStorage {
  readonly started = Promise.withResolvers<void>();
  readonly resume = Promise.withResolvers<void>();
  readonly batches: string[][] = [];

  override async deleteMany(keys: readonly string[]) {
    this.batches.push([...keys]);
    this.started.resolve();
    await this.resume.promise;
    return super.deleteMany(keys);
  }
}

describe("self-hosted Bun runtime: end-to-end sync", () => {
  it("keeps a distinct loopback port for each concurrently initialized server", async () => {
    const boots = await Promise.allSettled(Array.from({ length: 4 }, () => bootServer()));
    const servers = boots.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    for (const { dataDir, runtime, server } of servers) {
      onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
      onTestFinished(() => runtime.dispose());
      onTestFinished(() => server.close());
    }
    for (const result of boots) if (result.status === "rejected") throw result.reason;
    expect(new Set(servers.map((s) => s.baseUrl)).size).toBe(servers.length);
    for (const { server, baseUrl } of servers) {
      expect(server.hostname).toBe("127.0.0.1");
      expect(server.port).toBe(Number(new URL(baseUrl).port));
      expect((await fetch(baseUrl + "/health")).status).toBe(200);
    }
  });

  it("shares retained history through personal passwords, recovers with approval, and closes revoked sockets", async () => {
    const { baseUrl, dataDir, runtime, server, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const owner = await signUpAndCreateVault(api);
    const { sessionCookie: memberCookie, userId } = await api.signUpAccount({
      email: "member@test.invalid",
      password: "another correct horse battery",
      name: "Member",
    });
    const request = async (cookie: string, path: string, method = "GET", body?: unknown) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { cookie, origin: baseUrl, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { response, json: (await response.json()) as Record<string, any> };
    };
    const ownerIdentity = await request(owner.sessionCookie, "/v1/auth/get-session");
    const organizationId = (await request(owner.sessionCookie, "/v1/organizations")).json
      .organizations[0].id as string;
    const wrapped = await createPasswordWrappedRemoteVaultKey("owner keeps a private passphrase");
    const created = await request(owner.sessionCookie, "/v1/vaults", "POST", {
      name: "Shared history",
      organizationId,
      initialWrapper: { kind: "password", envelope: wrapped.envelope },
    });
    expect(created.response.status).toBe(201);
    const vaultId = created.json.vault.id as string;
    const { token: ownerToken } = await api.issueSyncToken(
      owner.sessionCookie,
      vaultId,
      testId("owner-device"),
    );
    const ownerSocket = await connectSocket(baseUrl, vaultId, ownerToken);
    onTestFinished(() => ownerSocket.terminate());
    await sendHello(ownerSocket, "hello-owner");
    for (let revision = 0; revision < 2; revision++) {
      await uploadBlob(
        baseUrl,
        ownerToken,
        vaultId,
        testId(`history-${revision}`),
        `encrypted historical content ${revision}`,
      );
      ownerSocket.send(
        JSON.stringify({
          type: "commit_mutations",
          requestId: `commit-${revision}`,
          mutations: [
            {
              mutationId: testId(`mutation-${revision}`),
              entryId: testId("shared-file"),
              op: "upsert",
              baseRevision: revision,
              blobId: testId(`history-${revision}`),
              encryptedMetadata: `metadata-${revision}`,
            },
          ],
        }),
      );
      await nextMessage(ownerSocket, (message) => message.type === "commit_mutations_committed");
    }
    const invite = await request(
      owner.sessionCookie,
      `/v1/organizations/${organizationId}/invitations`,
      "POST",
      { email: "member@test.invalid", role: "member" },
    );
    expect(invite.response.status).toBe(201);
    expect(
      (await request(memberCookie, `/v1/invitations/${invite.json.id}/accept`, "POST")).response
        .status,
    ).toBe(200);
    expect((await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).response.status).toBe(
      403,
    );
    expect(
      (await request(memberCookie, `/v1/vaults/${owner.vaultId}/bootstrap`)).response.status,
    ).toBe(403);
    let loseCompleteResponse = true;
    const http = (cookie: string): HttpClient => ({
      request: async (input) => {
        const headers = new Headers(input.headers);
        headers.delete("authorization");
        headers.set("cookie", cookie);
        headers.set("origin", baseUrl);
        const response = await fetch(input.url, {
          method: input.method,
          headers,
          body: input.body,
        });
        const json = await response.json();
        if (
          cookie === memberCookie &&
          input.url.endsWith("/complete") &&
          loseCompleteResponse &&
          response.ok
        ) {
          loseCompleteResponse = false;
          throw new Error("response lost");
        }
        return { status: response.status, json };
      },
    });
    const secrets = new Map<string, StoredKeyReceiver>();
    const secretStore = {
      read: async (scope: string) => secrets.get(scope) ?? null,
      write: async (scope: string, value: StoredKeyReceiver | null) => {
        if (value) secrets.set(scope, value);
        else secrets.delete(scope);
      },
    };
    const memberClient = new SharingClient(http(memberCookie), baseUrl, "cookie-auth");
    let receiver = new SharingManager(memberClient, userId, secretStore);
    const sender = new SharingManager(
      new SharingClient(http(owner.sessionCookie), baseUrl, "cookie-auth"),
      ownerIdentity.json.user.id,
      secretStore,
    );
    const pending = await receiver.begin(vaultId);
    await expect(sender.approve(pending, wrapped.remoteVaultKey, "wrong-code")).rejects.toThrow(
      "verification code",
    );
    await sender.approve(pending, wrapped.remoteVaultKey, await receiver.verificationCode(pending));
    const password = "member has a separate passphrase";
    await expect(receiver.receive(vaultId, password, password)).rejects.toThrow("response lost");
    // Recreate the manager to model a device restart after an ambiguous response.
    receiver = new SharingManager(memberClient, userId, secretStore);
    await receiver.receive(vaultId, password, password);
    expect(secrets.size).toBe(0);
    const bootstrap = (await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).json;
    expect(bootstrap.wrappers).toHaveLength(1);
    expect(bootstrap.wrappers[0].userId).toBe(userId);
    expect(
      await unwrapRemoteVaultKeyWithPassword(password, bootstrap.wrappers[0].envelope, {
        vaultId,
        userId,
      }),
    ).toEqual(wrapped.remoteVaultKey);
    const recovery = await receiver.begin(vaultId);
    expect(recovery.purpose).toBe("recovery");
    await sender.approve(
      recovery,
      wrapped.remoteVaultKey,
      await receiver.verificationCode(recovery),
    );
    const recoveredPassword = "a freshly recovered personal phrase";
    await receiver.receive(vaultId, recoveredPassword, recoveredPassword);
    await receiver.changePassword(
      vaultId,
      wrapped.remoteVaultKey,
      "another personally chosen phrase",
      "another personally chosen phrase",
    );
    const ownerBootstrap = (await request(owner.sessionCookie, `/v1/vaults/${vaultId}/bootstrap`))
      .json;
    expect(ownerBootstrap.wrappers[0].envelope).toEqual(wrapped.envelope);
    const { token } = await api.issueSyncToken(memberCookie, vaultId, testId("member-device"));
    const memberSocket = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => memberSocket.terminate());
    await sendHello(memberSocket, "hello-member");
    memberSocket.send(
      JSON.stringify({
        type: "list_entry_versions",
        requestId: "history",
        entryId: testId("shared-file"),
        before: null,
        limit: 10,
      }),
    );
    const history = await nextMessage(
      memberSocket,
      (message) => message.type === "entry_versions_listed",
    );
    expect(history).toMatchObject({
      versions: expect.arrayContaining([expect.objectContaining({ blobId: testId("history-1") })]),
    });
    const closed = new Promise<number>((resolve) =>
      memberSocket.once("close", (code) => resolve(code)),
    );
    expect(
      (
        await request(
          owner.sessionCookie,
          `/v1/organizations/${organizationId}/members/${userId}`,
          "DELETE",
        )
      ).response.status,
    ).toBe(200);
    expect(await closed).toBe(1012);
    const deniedBlob = await fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${testId("history-1")}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deniedBlob.status).toBe(403);
    expect(
      (
        await request(memberCookie, "/v1/sync/token", "POST", {
          vaultId,
          localVaultId: testId("member-device"),
        })
      ).response.status,
    ).toBe(403);
    expect(
      (await request(memberCookie, `/v1/invitations/${invite.json.id}/accept`, "POST")).response
        .status,
    ).toBe(200);
    expect((await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).response.status).toBe(
      403,
    );
    for (const page of ["organizations", "invitations"])
      expect((await fetch(`${baseUrl}/${page}`)).status).toBe(200);
  }, 20000);

  it("renews the existing Bun socket and continues handling requests", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const device = testId("renewal-device");
    const initial = await api.issueSyncToken(sessionCookie, vaultId, device);
    const first = await connectSocket(baseUrl, vaultId, initial.token);
    onTestFinished(() => first.terminate());
    const hello = await sendHello(first, "opening");
    expect(hello.reauthenticateAfterMs).toBeGreaterThan(0);
    const fresh = await api.issueSyncToken(sessionCookie, vaultId, device);
    const renewed = nextMessage(first);
    first.send(JSON.stringify({ type: "reauthenticate", requestId: "renew", token: fresh.token }));
    expect(await renewed).toMatchObject({
      type: "reauthenticated",
      requestId: "renew",
      reauthenticateAfterMs: expect.any(Number),
    });
    const ack = nextMessage(first);
    first.send(JSON.stringify({ type: "heartbeat", requestId: "still-connected" }));
    expect(await ack).toMatchObject({ type: "heartbeat_ack" });
  });

  it("rejects a WebSocket reconnect to a paused vault with 503", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pause-device"));
    const socket = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => socket.terminate());
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    const coordinator = runtime.coordinatorNamespace.getByName(vaultId);
    const paused = await coordinator.fetch(
      new Request(`http://internal/internal/v1/vaults/${vaultId}/sync-pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "test" }),
      }),
    );
    expect(paused.status).toBe(200);
    expect(await closed).toBe(1013);
    await expect(connectSocket(baseUrl, vaultId, token)).rejects.toThrow(
      "Unexpected server response: 503",
    );
  });

  it("syncs a mutation between two simulated devices with no Cloudflare dependency", async () => {
    const { dataDir, runtime, server, baseUrl, api } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token: tokenA } = await api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
    const { token: tokenB } = await api.issueSyncToken(sessionCookie, vaultId, testId("device-b"));

    const deviceA = await connectSocket(baseUrl, vaultId, tokenA);
    const deviceB = await connectSocket(baseUrl, vaultId, tokenB);
    onTestFinished(() => deviceA.close());
    onTestFinished(() => deviceB.close());

    // "hello" is what provisions the vault's coordinator state
    // (VaultLifecycleService.ensureVaultState) on first contact - staging a
    // blob before any device has said hello has nothing to stage against.
    await sendHello(deviceA, "hello-a");
    await sendHello(deviceB, "hello-b");

    await uploadBlob(baseUrl, tokenA, vaultId, testId("blob-1"), "encrypted file contents");

    const deviceBBroadcast = nextMessage(deviceB, (m) => m.type === "cursor_advanced");

    const committed = await commitFirstEntry(deviceA, "ciphertext-from-device-a");
    expect(committed).toMatchObject({
      results: [{ status: "accepted", entryId: testId("entry-1"), revision: 1 }],
    });

    await deviceBBroadcast;

    const listed = await listEntryStates(deviceB);
    expect(listed).toMatchObject({
      entries: [
        {
          entryId: testId("entry-1"),
          revision: 1,
          encryptedMetadata: "ciphertext-from-device-a",
        },
      ],
    });
  });

  it("acknowledges a purge without waiting for disk and lets only an existing download finish", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-purge-"));
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const deletes: string[] = [];
    class SlowDownload extends LocalDiskBlobObjectStorage {
      private firstRead = true;

      override async download(key: string) {
        if (this.firstRead) {
          this.firstRead = false;
          started.resolve();
          await resume.promise;
        }
        return super.download(key);
      }
      override async deleteMany(keys: readonly string[]) {
        deletes.push(...keys);
        return super.deleteMany(keys);
      }
    }
    const disk = new SlowDownload(path.join(dataDir, "blobs"));
    const { runtime, server, baseUrl, api } = await bootServer(dataDir, undefined, disk);
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token: a } = await api.issueSyncToken(sessionCookie, vaultId, testId("a"));
    const { token: b } = await api.issueSyncToken(sessionCookie, vaultId, testId("b"));
    const first = await connectSocket(baseUrl, vaultId, a);
    const second = await connectSocket(baseUrl, vaultId, b);
    onTestFinished(() => first.terminate());
    onTestFinished(() => second.terminate());
    onTestFinished(() => resume.resolve());
    await sendHello(first, "a");
    await sendHello(second, "b");
    const ids = [testId("reading"), testId("unused")];
    for (const id of ids) await uploadBlob(baseUrl, a, vaultId, id, "body");
    for (const op of ["upsert", "delete"]) {
      first.send(
        JSON.stringify({
          type: "commit_mutations",
          requestId: op,
          mutations: ids.map((id) => ({
            entryId: id,
            op,
            mutationId: testId(op + id),
            baseRevision: op === "upsert" ? 0 : 1,
            blobId: op === "upsert" ? id : null,
            encryptedMetadata: "meta",
          })),
        }),
      );
      expect(await nextMessage(first, (m) => m.requestId === op)).toMatchObject({
        results: ids.map(() => ({ status: "accepted" })),
      });
    }
    const download = (id: string) =>
      fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${id}`, {
        headers: { authorization: `Bearer ${b}` },
      });
    const active = download(testId("reading"));
    await started.promise;
    first.send(
      JSON.stringify({
        type: "purge_deleted_entries",
        requestId: "purge",
        entries: ids.map((entryId) => ({ entryId, revision: 2 })),
      }),
    );
    expect(await nextMessage(first, (m) => m.requestId === "purge")).toMatchObject({
      results: ids.map(() => ({ status: "accepted" })),
    });
    await listEntryStates(second);
    expect(deletes).toEqual([]);
    for (const id of ids) {
      expect(await disk.exists(`${vaultId}/${id}`)).toBe(true);
      expect((await download(id)).status).toBe(404);
    }
    second.send(
      JSON.stringify({
        type: "commit_mutations",
        requestId: "reuse",
        mutations: [
          {
            entryId: testId("copy"),
            op: "upsert",
            mutationId: testId("copy"),
            baseRevision: 0,
            blobId: testId("reading"),
            encryptedMetadata: "meta",
          },
        ],
      }),
    );
    expect(await nextMessage(second, (m) => m.requestId === "reuse")).toMatchObject({
      results: [{ status: "rejected", code: "blob_not_found" }],
    });
    resume.resolve();
    expect(await (await active).text()).toBe("body");
  });

  async function startQuotaCleanup() {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-pressure-"));
    const disk = new SlowDeleteDisk(path.join(dataDir, "blobs"));
    const { runtime, server, baseUrl, api } = await bootServer(dataDir, undefined, disk);
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());
    const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
    const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pressure"));
    const ws = await connectSocket(baseUrl, vaultId, token);
    onTestFinished(() => ws.terminate());
    onTestFinished(() => disk.resume.resolve());
    await sendHello(ws, "hello");
    const coordinator = new CoordinatorClient(runtime.coordinatorNamespace);
    const policy = await coordinator.applyVaultPolicy(vaultId, {
      syncedVaults: 1,
      storageLimitBytes: 4,
      versionHistoryRetentionDays: 1,
    });
    expect(await policy.json()).toMatchObject({ applied: true });
    await uploadBlob(baseUrl, token, vaultId, testId("blob-1"), "body");
    await commitFirstEntry(ws, "before");
    ws.send(
      JSON.stringify({
        type: "commit_mutations",
        requestId: "del",
        mutations: [
          {
            mutationId: testId("delete"),
            entryId: testId("entry-1"),
            baseRevision: 1,
            op: "delete",
            blobId: null,
            encryptedMetadata: "deleted",
          },
        ],
      }),
    );
    expect(await nextMessage(ws, (m) => m.requestId === "del")).toMatchObject({
      results: [{ status: "accepted" }],
    });
    ws.send(
      JSON.stringify({
        type: "purge_deleted_entries",
        requestId: "purge",
        entries: [{ entryId: testId("entry-1"), revision: 2 }],
      }),
    );
    expect(await nextMessage(ws, (m) => m.requestId === "purge")).toMatchObject({
      results: [{ status: "accepted" }],
    });

    const upload = fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${testId("replacement")}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "x-blob-size": "4" },
      body: "next",
    });
    await disk.started.promise;
    return { upload, ws, coordinator, vaultId, disk };
  }

  it("holds new sync requests during quota cleanup while heartbeats keep the same socket alive", async () => {
    const { upload, ws, vaultId, disk } = await startQuotaCleanup();
    const replies: string[] = [];
    const list = listEntryStates(ws).then(() => replies.push("list"));
    ws.send(JSON.stringify({ type: "heartbeat", requestId: "ping" }));
    const heartbeat = await nextMessage(ws, (m) => m.requestId === "ping");
    expect(heartbeat.type).toBe("heartbeat_ack");
    expect(replies).toEqual([]);
    expect(await disk.exists(`${vaultId}/${testId("blob-1")}`)).toBe(true);
    disk.resume.resolve();
    const [response] = await Promise.all([upload, list]);
    expect(response.status).toBe(201);
    expect(replies).toEqual(["list"]);
    expect(await disk.exists(`${vaultId}/${testId("blob-1")}`)).toBe(false);
    expect(await disk.exists(`${vaultId}/${testId("replacement")}`)).toBe(true);
  }, 15_000);

  it("applies access changes while a WebSocket query is waiting for quota cleanup", async () => {
    const { upload, ws, coordinator, vaultId, disk } = await startQuotaCleanup();
    const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
    const replies: Record<string, unknown>[] = [];
    ws.on("message", (data) => replies.push(decodeMessage(data)));
    requestEntryStates(ws);
    // The heartbeat confirms the earlier message reached the server.
    ws.send(JSON.stringify({ type: "heartbeat", requestId: "ping" }));
    await nextMessage(ws, (m) => m.requestId === "ping");
    await coordinator.refreshSharingAccess(vaultId);
    expect((await coordinator.setSyncPause(vaultId, "maintenance")).status).toBe(200);
    expect(await closed).toBe(1013);
    disk.resume.resolve();
    expect((await upload).status).toBe(503);
    expect(replies).not.toContainEqual(expect.objectContaining({ type: "entry_states_listed" }));
  });

  it("restarts a pending GC job without blocking an unrelated WebSocket commit on disk deletion", async () => {
    const first = await bootServer();
    onTestFinished(() => rmSync(first.dataDir, { recursive: true, force: true }));
    const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
    const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
    const original = await connectSocket(first.baseUrl, vaultId, token);
    await sendHello(original, "hello");
    await uploadBlob(first.baseUrl, token, vaultId, testId("abandoned"), "old");
    await uploadBlob(first.baseUrl, token, vaultId, testId("blob-1"), "good");
    original.terminate();
    await first.server.close();
    await first.runtime.dispose();

    const db = new Database(path.join(first.dataDir, "vaults", vaultId + ".sqlite"));
    try {
      db.prepare("UPDATE blobs SET delete_after=1 WHERE blob_id=unhex(?, '-')").run(
        testId("abandoned"),
      );
      db.exec("UPDATE maintenance_jobs SET due_at=1 WHERE key='blob_gc'");
    } finally {
      db.close(true);
    }

    const disk = new SlowDeleteDisk(path.join(first.dataDir, "blobs"));
    const second = await bootServer(first.dataDir, undefined, disk);
    onTestFinished(() => second.runtime.dispose());
    onTestFinished(() => second.server.close());
    try {
      await second.runtime.coordinatorNamespace.getOrCreateRuntime(vaultId).ready;
      await disk.started.promise;
      const socket = await connectSocket(second.baseUrl, vaultId, token);
      onTestFinished(() => socket.terminate());
      await sendHello(socket, "hello");
      socket.send(
        JSON.stringify({
          type: "commit_mutations",
          requestId: "late",
          mutations: [
            {
              entryId: testId("old"),
              mutationId: testId("late"),
              op: "upsert",
              baseRevision: 0,
              blobId: testId("abandoned"),
              encryptedMetadata: "late",
            },
          ],
        }),
      );
      expect(await nextMessage(socket, (m) => m.requestId === "late")).toMatchObject({
        results: [{ status: "rejected", code: "blob_not_found" }],
      });
      expect(await commitFirstEntry(socket, "new")).toMatchObject({
        results: [{ status: "accepted" }],
      });
      expect(disk.batches).toEqual([[`${vaultId}/${testId("abandoned")}`]]);
    } finally {
      disk.resume.resolve();
    }
  }, 15_000);
});
