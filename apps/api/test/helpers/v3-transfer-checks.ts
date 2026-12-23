import { commit, hello, type LifecycleFixture, type SyncFixture } from "./v3-socket";
import { expect, it } from "vitest";
import {
  beginHeaders,
  child,
  expectCiphertext,
  id,
  json,
  mutation,
  object,
  plan,
} from "./v3-client";

export function transferChecks(setup: SyncFixture, withMaintenance: LifecycleFixture) {
  it("routes identical transfer and root IDs to independent vaults using only the sync token", async () => {
    const { owner, otherVault } = await setup();
    const other = await otherVault();
    expect(other.vaultId).not.toBe(owner.vaultId);
    const file = plan();
    const path = "transfers/" + file.transferId;
    expect(
      (await owner.vaultRequest(path, "PUT", file.root.bytes, await beginHeaders(file))).status,
    ).toBe(404);
    await json(owner.begin(file));
    expect(await json(other.status(file), 404)).toMatchObject({ error: "upload_not_found" });
    expect((await owner.send(path + "?vaultId=" + other.vaultId)).status).toBe(400);
    const second = {
      ...file,
      root: { ...file.root, bytes: new Uint8Array(file.root.sizeBytes).fill(17) },
    };
    await json(other.begin(second));
    for (const [device, input] of [
      [owner, file],
      [other, second],
    ] as const) {
      expect(await commit(await hello(device), mutation(input))).toMatchObject({
        results: [{ status: "accepted" }],
      });
    }
    const { root, entryId } = file;
    await expectCiphertext(owner.direct(root.blobId, entryId, 1), root);
    await expectCiphertext(other.direct(root.blobId, entryId, 1), second.root);
    expect(
      (
        await owner.vaultRequest(
          `roots/${root.blobId}/objects/${root.blobId}?entryId=${entryId}&revision=1`,
        )
      ).status,
    ).toBe(404);
  });

  it("streams current and historical whole objects by exact revision from seeded legacy rows", async () => {
    const { owner, peer, seedLegacyWholeBlob, maintenance } = await withMaintenance();
    const socket = await owner.connect();
    expect(await socket.request("hello", { lastKnownCursor: 0 })).toMatchObject({
      type: "hello_ack",
    });
    const entryId = id();
    const roots = [object(), object(), object()];
    for (const [index, root] of roots.entries()) {
      root.bytes.fill(index);
      await seedLegacyWholeBlob(root.blobId, root.bytes);
    }
    const hex = (uuid: string) => uuid.replaceAll("-", "");
    const now = Date.now();
    const expiresAt = now + 86_400_000;
    const localId = hex(id());
    await maintenance.sql(
      `UPDATE blobs SET state = 'live', delete_after = NULL WHERE blob_id IN (X'${hex(roots[1].blobId)}', X'${hex(roots[2].blobId)}')`,
    );
    await maintenance.sql(`
			INSERT INTO entries (entry_id, revision, blob_id, encrypted_metadata, deleted, updated_seq, updated_at, updated_by_user_id, updated_by_local_vault_id)
			VALUES (X'${hex(entryId)}', 3, X'${hex(roots[2].blobId)}', 'opaque', 0, 3, ${now}, 'legacy-user', X'${localId}')
		`);
    await maintenance.sql(`
			INSERT INTO entry_versions (version_id, entry_id, source_revision, op_type, blob_id, encrypted_metadata, reason, captured_at, expires_at, created_by_user_id, created_by_local_vault_id)
			VALUES (X'${hex(id())}', X'${hex(entryId)}', 2, 'upsert', X'${hex(roots[1].blobId)}', 'opaque', 'auto', ${now}, ${expiresAt}, 'legacy-user', X'${localId}')
		`);
    await maintenance.sql(`UPDATE coordinator_state SET current_cursor = 3 WHERE id = 1`);
    for (const revision of [2, 3]) {
      const { blobId, bytes } = roots[revision - 1];
      expect(
        await socket.request("get_object", { rootId: blobId, entryId, revision }),
      ).toMatchObject({ type: "get_object_failed", code: "invalid_root_kind" });
      const get = await peer.direct(blobId, entryId, revision);
      expect(get.status).toBe(200);
      expect(get.headers.get("cache-control")).toBe("private, no-store");
      expect(get.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
      expect((await peer.direct(blobId, entryId, revision === 3 ? 2 : 3)).status).toBe(409);
      const url = `roots/${blobId}/objects/${blobId}?entryId=${entryId}&revision=${revision}`;
      expect((await peer.send(url + "&pageId=" + id())).status).toBe(400);
      expect((await peer.send(url + "&maxBytes=48")).status).toBe(400);
      expect((await peer.send(url, "HEAD")).status).toBe(405);
      expect(
        (
          await peer.send(
            `roots/${blobId}/reads/${id()}`,
            "PUT",
            JSON.stringify({ entryId, revision }),
          )
        ).status,
      ).toBe(409);
    }
  });

  it("seals one ciphertext PUT and keeps legacy access, device ownership and retry identity distinct", async () => {
    const { owner, peer } = await setup();
    const input = plan(object("block", 32));
    const rootId = input.root.blobId;
    expect(await json(owner.status(input), 404)).toMatchObject({ error: "upload_not_found" });
    expect(await json(owner.begin(input))).toMatchObject({ phase: "sealed", changed: true });
    expect(await json(owner.begin(input))).toMatchObject({ phase: "sealed" });
    expect(await json(peer.status(input), 403)).toMatchObject({ error: "upload_forbidden" });
    expect((await peer.cancel(input)).status).toBe(403);
    expect((await owner.vaultRequest(`blobs/${rootId}`)).status).toBe(404);
    expect(
      (
        await owner.vaultRequest(`blobs/${rootId}`, "PUT", input.root.bytes, {
          "x-blob-size": "32",
        })
      ).status,
    ).toBe(404);
    expect(await json(owner.direct(rootId, input.entryId, 1), 409)).toMatchObject({
      error: "invalid_reference",
    });
    expect(await json(owner.renew(input))).toMatchObject({ phase: "sealed" });
    const retry = plan(input.root, input.entryId, 1);
    expect(await json(owner.begin({ ...retry, transferId: input.transferId }), 409)).toMatchObject({
      error: "upload_conflict",
    });
    expect((await owner.cancel(input)).status).toBe(204);
    expect((await owner.cancel(input)).status).toBe(204);
    expect(await json(owner.status(input), 409)).toMatchObject({ error: "upload_closed" });
  });

  it("accepts only bounded, unambiguous plans and verifies bytes before sealing", async () => {
    const { owner } = await setup();
    const input = plan();
    const path = "transfers/" + input.transferId;
    const headers = await beginHeaders(input);
    expect((await owner.send(path, "GET", undefined, { authorization: "" })).status).toBe(401);
    expect(
      (
        await owner.send(path, "PUT", input.root.bytes, {
          ...headers,
          authorization: "Bearer invalid",
        })
      ).status,
    ).toBe(401);
    const malformed: Record<string, string>[] = [
      { "x-synch-entry-id": "bad" },
      { "x-synch-base-revision": "00" },
      { "x-synch-cipher-sha256": "zz" },
      { "x-synch-root-kind": "whole" },
      { "x-synch-extra": "unknown" },
      { "x-synch-cipher-bytes": "9007199254740992" },
    ];
    for (const patch of malformed) {
      expect(
        (await owner.send(path, "PUT", input.root.bytes, { ...headers, ...patch })).status,
      ).toBe(400);
    }
    expect((await owner.status(input)).status).toBe(404);
    expect((await owner.send(path, "HEAD")).status).toBe(405);
    for (const size of [47, 49]) {
      expect(await json(owner.send(path, "PUT", new Uint8Array(size), headers), 400)).toMatchObject(
        { error: "size_mismatch" },
      );
    }
    expect(await json(owner.send(path, "PUT", new Uint8Array(48), headers), 400)).toMatchObject({
      error: "checksum_mismatch",
    });
    expect(await json(owner.status(input))).toMatchObject({
      phase: "open",
      root: { state: "missing" },
    });
    expect(await json(owner.begin(input))).toMatchObject({ phase: "sealed" });
    for (const suffix of [
      "?after=invalid",
      "?pageId=" + id(),
      "?parentId=" + id() + "&parentId=" + id(),
    ]) {
      expect((await owner.status(input, suffix)).status).toBe(400);
    }
    expect((await owner.send(path + "/renew", "POST", "bad")).status).toBe(400);
    expect((await owner.cancel(input)).status).toBe(204);
  });

  it("orders page declarations, validates paths and seals only a complete manifest", async () => {
    const { owner } = await setup();
    const input = plan(object("manifest"));
    const page = object("page");
    const block = object();
    const path = "transfers/" + input.transferId;
    const headers = await beginHeaders(input, "page", 1);
    expect((await owner.send(path, "PUT", "unexpected", headers)).status).toBe(400);
    expect((await owner.status(input)).status).toBe(404);
    expect(await json(owner.begin(input, "page", 1))).toMatchObject({ phase: "open" });
    const members = `transfers/${input.transferId}/members/${input.root.blobId}/0`;
    for (const bad of [
      "",
      "{",
      new Uint8Array([255]),
      " ".repeat(65537),
      JSON.stringify({ children: [child(page)], extra: 1 }),
    ]) {
      expect((await owner.send(members, "PUT", bad)).status).toBe(400);
    }
    expect(await json(owner.declare(input, [child(page, "new", 1)]))).toMatchObject({
      missingIds: [page.blobId],
    });
    expect(await json(owner.declare(input, [child(block)], page.blobId))).toMatchObject({
      missingIds: [block.blobId],
    });
    expect((await owner.put(input, block)).status).toBe(409);
    expect((await owner.put(input, page)).status).toBe(409);
    expect((await owner.seal(input)).status).toBe(409);
    expect(await json(owner.put(input, block, page.blobId))).toMatchObject({ changed: true });
    expect(await json(owner.put(input, block, page.blobId))).toMatchObject({ changed: false });
    expect(await json(owner.put(input, page))).toMatchObject({ changed: true });
    expect(await json(owner.put(input, input.root))).toMatchObject({ phase: "open" });
    expect(await json(owner.seal(input))).toMatchObject({ phase: "sealed" });
    expect(await json(owner.status(input, "?parentId=" + page.blobId))).toMatchObject({
      after: null,
      children: [{ blobId: block.blobId, state: "live" }],
    });
    expect((await owner.cancel(input)).status).toBe(204);
  });
}
