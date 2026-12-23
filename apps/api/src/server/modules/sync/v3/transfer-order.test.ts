import {
  barrier,
  blockMutation,
  holdBody,
  routeFixture as fixture,
} from "../../../../../test/helpers/v3-route";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author } from "../../../../../test/helpers/vault-engine";
import { uploadPlan } from "../../../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../../../test/helpers/v3-commit";
import { beginHeaders, child, id, json, object, plan } from "../../../../../test/helpers/v3-client";

afterEach(closeAllTestSqliteCoordinators);

type Engine = Awaited<ReturnType<typeof fixture>>["engine"];

async function seedManifest(engine: Engine) {
  const input = uploadPlan("read", "block", 1);
  const file = await sealUpload(engine.uploads, author, input);
  await engine.entries.commitV3(author, { mutations: [file] });
  const read = { readId: id(), rootId: input.root.blobId };
  const source = { entryId: input.entryId, revision: 1 };
  return { read, source };
}

async function heldAdmission() {
  const gate = barrier();
  let paused = false;
  const f = await fixture({
    createVerifier: () => ({
      async verifySyncToken() {
        if (paused) {
          paused = false;
          await gate.wait();
        }
        return {
          ...author,
          sub: author.userId,
          displayName: "User",
          accessVersion: 1,
          exp: Math.floor(Date.now() / 1000) + 120,
          socketExp: Math.floor(Date.now() / 1000) + 600,
        };
      },
    }),
  });
  return {
    ...f,
    gate,
    hold: () => {
      paused = true;
    },
  };
}

it.each(["same", "other", "unrelated"] as const)(
  "matches an earlier block upload after identity verification (%s)",
  async (device) => {
    const { gate, hold, client, engine, broadcastCursor } = await heldAdmission();
    const input = plan();
    hold();
    const pending = client.begin(input);
    await gate.started;
    try {
      if (device === "other")
        await engine.uploads.cancel({ ...author, localVaultId: id() }, input.transferId);
      else expect((await client.cancel(device === "same" ? input : plan())).status).toBe(204);
    } finally {
      gate.resume();
    }
    if (device === "same") {
      expect(await json(pending, 409)).toMatchObject({ error: "upload_cancelled" });
      expect(broadcastCursor).not.toHaveBeenCalled();
      expect(await json(client.begin(input))).toMatchObject({ phase: "sealed" });
    } else {
      expect(await json(pending)).toMatchObject({ phase: "sealed" });
    }
    expect(broadcastCursor).not.toHaveBeenCalled();
  },
);

it.each(["begin", "batch"])(
  "replays a committed %s even if cancelled during HTTP verification",
  async (operation) => {
    const { gate, hold, client, blobStorage, broadcastCursor } = await heldAdmission();
    const input = plan();
    await client.submit(input);
    hold();
    const pending = operation === "batch" ? client.batch(input, plan()) : client.begin(input);
    await gate.started;
    try {
      expect((await client.cancel(input)).status).toBe(204);
    } finally {
      gate.resume();
    }
    const result = await json(pending);
    if (operation === "begin")
      expect(result).toMatchObject({ phase: "receipt", revision: 1, cursor: 1 });
    if (operation === "batch")
      expect(result).toMatchObject({
        results: [{ status: "receipt", revision: 1, cursor: 1 }, { status: "sealed" }],
      });
    expect(broadcastCursor).toHaveBeenCalledExactlyOnceWith(1);
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(operation === "batch" ? 2 : 1);
  },
);

it("keeps other batch items when one was cancelled while verifying HTTP access", async () => {
  const { gate, hold, client, blobStorage } = await heldAdmission();
  const first = plan();
  const second = plan();
  hold();
  const pending = client.batch(first, second);
  await gate.started;
  try {
    expect((await client.cancel(first)).status).toBe(204);
  } finally {
    gate.resume();
  }
  expect(await json(pending)).toMatchObject({
    results: [
      { transferId: first.transferId, status: "rejected", code: "upload_cancelled" },
      { transferId: second.transferId, status: "sealed" },
    ],
  });
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it.each(["members", "object"])(
  "does not open %s on a lease replaced during HTTP verification",
  async (operation) => {
    const { gate, hold, client, engine, blobStorage } = await heldAdmission();
    const { read, source } = await seedManifest(engine);
    const ref = { ...read, ...source };
    await engine.downloads.acquire(author, ref);
    hold();
    const path = operation === "members" ? "members" : `objects/${read.rootId}`;
    const pending = client.send(`roots/${read.rootId}/${path}?readId=${read.readId}`);
    await gate.started;
    try {
      expect(
        (await client.send(`roots/${read.rootId}/reads/${read.readId}`, "DELETE")).status,
      ).toBe(204);
      await engine.downloads.acquire(author, ref);
    } finally {
      gate.resume();
    }
    expect(await json(pending, 409)).toMatchObject({ error: "read_cancelled" });
    expect(blobStorage.download).not.toHaveBeenCalled();
  },
);

it("keeps an earlier read renewal from reviving a lease after release", async () => {
  const { gate, hold, client, engine } = await heldAdmission();
  const { read, source } = await seedManifest(engine);
  await engine.downloads.acquire(author, { ...read, ...source });
  hold();
  const pending = client.send(
    `roots/${read.rootId}/reads/${read.readId}`,
    "PUT",
    JSON.stringify(source),
  );
  await gate.started;
  try {
    expect((await client.send(`roots/${read.rootId}/reads/${read.readId}`, "DELETE")).status).toBe(
      204,
    );
  } finally {
    gate.resume();
  }
  expect(await json(pending, 409)).toMatchObject({ error: "read_cancelled" });
  await expect(engine.downloads.members(author, read)).rejects.toThrow("read_expired");
});

it.each(["declare", "renew", "seal"])(
  "never applies a delayed %s to a replacement reservation",
  async (operation) => {
    const { request, client, engine } = await fixture();
    const input = plan(object("manifest"));
    const { transferId, root } = input;
    await json(client.begin(input, "block", 1));
    const declaration = operation === "declare";
    const gate = holdBody(
      declaration ? JSON.stringify({ children: [child(object())] }) : undefined,
    );
    const init = { method: declaration ? "PUT" : "POST", body: gate.body, duplex: "half" };
    const suffix = declaration ? `members/${root.blobId}/0` : operation;
    const pending = request(`/v1/sync/transfers/${transferId}/${suffix}`, init);
    await gate.started;
    const replacement = { ...input, mutationId: id() };
    try {
      expect((await client.cancel(input)).status).toBe(204);
      await engine.blobs.runGc();
      await json(client.begin(replacement, "block", 1));
    } finally {
      gate.resume();
    }
    expect(await json(pending, 409)).toMatchObject({ error: "upload_cancelled" });
    expect(await json(client.status(replacement))).toMatchObject({
      phase: "open",
      declaredMembers: 0,
    });
    expect(await json(client.declare(replacement, [child(object())]))).toMatchObject({
      replay: false,
    });
  },
);

it("cancels the first reservation even when it is created while DELETE is reading its body", async () => {
  const { request, client } = await fixture();
  const input = plan(object("manifest"));
  const path = `/v1/sync/transfers/${input.transferId}`;
  const headers = await beginHeaders(input, "block", 1);
  const begin = holdBody();
  const stop = holdBody();
  const put = { method: "PUT", headers, body: begin.body, duplex: "half" };
  const starting = request(path, put);
  await begin.started;
  const remove = { method: "DELETE", body: stop.body, duplex: "half" };
  const cancelling = request(path, remove);
  await stop.started;
  begin.resume();
  try {
    expect(await json(starting)).toMatchObject({ phase: "open" });
  } finally {
    stop.resume();
  }
  expect((await cancelling).status).toBe(204);
  expect(await json(client.status(input), 409)).toMatchObject({ error: "upload_closed" });
});

it("ignores a delayed cancellation after commit, collection and reassignment of the transfer ID", async () => {
  const { client, gate, hold, engine } = await heldAdmission();
  const first = plan();
  await json(client.begin(first));
  const next = { ...plan(object("manifest")), transferId: first.transferId };
  hold();
  const pending = client.cancel(first);
  await gate.started;
  try {
    await engine.entries.commitV3(author, { mutations: [blockMutation(first)] });
    await engine.blobs.runGc();
    await json(client.begin(next, "block", 1));
    expect(await engine.uploads.status(author, next)).toMatchObject({ phase: "open" });
  } finally {
    gate.resume();
  }
  expect((await pending).status).toBe(204);
  expect(await engine.uploads.status(author, next)).toMatchObject({ phase: "open" });
});

it("retires an earlier DELETE even when a replacement is still waiting to reserve the collected ID", async () => {
  const { request, engine, client } = await fixture();
  const first = plan();
  await json(client.begin(first));
  const path = `/v1/sync/transfers/${first.transferId}`;
  const stop = holdBody();
  const remove = { method: "DELETE", body: stop.body, duplex: "half" };
  const cancelling = request(path, remove);
  await stop.started;
  const next = { ...plan(object("manifest")), transferId: first.transferId };
  const begin = holdBody();
  try {
    await engine.entries.commitV3(author, { mutations: [blockMutation(first)] });
    await engine.blobs.runGc();
    const headers = await beginHeaders(next, "block", 1);
    const put = { method: "PUT", headers, body: begin.body, duplex: "half" };
    const starting = request(path, put);
    await begin.started;
    stop.resume();
    expect((await cancelling).status).toBe(204);
    begin.resume();
    expect(await json(starting)).toMatchObject({ phase: "open" });
  } finally {
    stop.resume();
    begin.resume();
  }
});

it("does not apply a delayed HTTP cancellation to a new upload with the same ID", async () => {
  const { request, client, engine } = await fixture();
  const input = plan(object("manifest"));
  await json(client.begin(input, "block", 1));
  const gate = holdBody();
  const init = { method: "DELETE", body: gate.body, duplex: "half" };
  const pending = request(`/v1/sync/transfers/${input.transferId}`, init);
  await gate.started;
  try {
    expect((await client.cancel(input)).status).toBe(204);
    await engine.blobs.runGc();
    await json(client.begin({ ...input, mutationId: id() }, "block", 1));
  } finally {
    gate.resume();
  }
  expect((await pending).status).toBe(204);
  expect(await json(client.status(input))).toMatchObject({ phase: "open" });
});

it.each(["release", "expiry"])(
  "keeps a new read acquired after %s while an earlier release is delayed",
  async (reason) => {
    const clock = createTestRuntime();
    const { request, engine, client } = await fixture({ runtime: clock });
    const { read, source } = await seedManifest(engine);
    const { expiresAt } = await engine.downloads.acquire(author, { ...read, ...source });
    clock.advanceTo(expiresAt - 5);
    const gate = holdBody();
    const init = { method: "DELETE", body: gate.body, duplex: "half" };
    const pending = request(`/v1/sync/roots/${read.rootId}/reads/${read.readId}`, init);
    await gate.started;
    try {
      if (reason === "release") {
        expect(
          (await client.send(`roots/${read.rootId}/reads/${read.readId}`, "DELETE")).status,
        ).toBe(204);
      } else {
        clock.advanceTo(expiresAt + 1);
        await engine.blobs.runGc();
      }
      await json(
        client.send(`roots/${read.rootId}/reads/${read.readId}`, "PUT", JSON.stringify(source)),
      );
      await expect(engine.downloads.members(author, read)).resolves.toMatchObject({ after: null });
    } finally {
      gate.resume();
    }
    expect((await pending).status).toBe(204);
    await expect(engine.downloads.members(author, read)).resolves.toMatchObject({ after: null });
  },
);

it("cancels a manifest before its bodyless HTTP request finishes", async () => {
  const { request, client } = await fixture();
  const input = plan(object("manifest"));
  const headers = await beginHeaders(input, "block", 1);
  const gate = holdBody();
  const init = { method: "PUT", headers, body: gate.body, duplex: "half" };
  const pending = request(`/v1/sync/transfers/${input.transferId}`, init);
  await gate.started;
  try {
    expect((await client.cancel(input)).status).toBe(204);
  } finally {
    gate.resume();
  }
  expect(await json(pending, 409)).toMatchObject({ error: "upload_cancelled" });
  expect(await json(client.status(input), 404)).toMatchObject({ error: "upload_not_found" });
});

it("releases a read before the HTTP request supplies its revision", async () => {
  const { request, engine, client } = await fixture();
  const { read, source } = await seedManifest(engine);
  const gate = holdBody(JSON.stringify(source));
  const init = { method: "PUT", body: gate.body, duplex: "half" };
  const pending = request(`/v1/sync/roots/${read.rootId}/reads/${read.readId}`, init);
  await gate.started;
  try {
    expect((await client.send(`roots/${read.rootId}/reads/${read.readId}`, "DELETE")).status).toBe(
      204,
    );
  } finally {
    gate.resume();
  }
  expect(await json(pending, 409)).toMatchObject({ error: "read_cancelled" });
  await expect(engine.downloads.members(author, read)).rejects.toThrow("read_expired");
});

it("cancels a direct HTTP block before hashing can create a reservation", async () => {
  const { client, engine, blobStorage } = await fixture();
  const input = plan();
  const started = Promise.withResolvers<void>();
  const put = engine.uploads.putBlock;
  vi.spyOn(engine.uploads, "putBlock").mockImplementationOnce((...args) => {
    const pending = put(...args);
    started.resolve();
    return pending;
  });
  const upload = client.begin(input);
  await started.promise;
  await engine.uploads.cancel(author, input.transferId);
  expect(await json(upload, 409)).toMatchObject({ error: "upload_cancelled" });
  expect(await json(client.status(input), 404)).toMatchObject({ error: "upload_not_found" });
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});
