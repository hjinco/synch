import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, onTestFinished } from "vitest";
import { S3BlobObjectStorage } from "../../src/deploy/runtimes/bun/s3-object-storage";
import { expectCiphertext, json, mutation, object, plan } from "../helpers/v3-client";
import { verifyStorageRecovery } from "../helpers/v3-recovery";
import { commit, hello, states } from "../helpers/v3-socket";
import { setupWithMaintenance } from "./v3-fixture";

// Exercise signed requests and real stream termination over loopback.
async function bucket(reply: "checksum" | "no-checksum" | "disconnect" | "corrupt") {
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const { method, url: path, headers } = request;
    if (!path?.startsWith("/sync/") || !headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")) {
      response.writeHead(403).end();
      return;
    }
    calls.push(method + " " + path);
    if (method === "GET") {
      const bytes = objects.get(path);
      if (bytes) response.end(bytes);
      else response.writeHead(404).end();
      return;
    }
    if (method !== "PUT") {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const checksum = createHash("sha256").update(bytes).digest("base64");
      if (
        headers["content-length"] !== String(bytes.length) ||
        headers["x-amz-checksum-sha256"] !== checksum
      ) {
        response.writeHead(400).end();
        return;
      }
      if (reply === "corrupt") bytes[0] ^= 1;
      objects.set(path, bytes);
      if (reply === "disconnect") return response.destroy();
      if (reply === "checksum") response.setHeader("x-amz-checksum-sha256", checksum);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing S3 test port");
  const storage = new S3BlobObjectStorage({
    endpoint: "http://127.0.0.1:" + address.port,
    bucket: "sync",
    accessKeyId: "test",
    secretAccessKey: "test",
    retries: 0,
  });
  return { ...(await setupWithMaintenance(storage)), calls, objects };
}

it.each(["checksum", "no-checksum"] as const)(
  "streams a v3 HTTP upload through S3 (%s) and verifies only when necessary",
  async (reply) => {
    const { owner, peer, calls, objects } = await bucket(reply);
    const writer = await hello(owner);
    const file = plan(object("block", 512 * 1024 + 32));
    expect(await json(owner.begin(file))).toMatchObject({ phase: "sealed" });
    const [key] = objects.keys();
    expect(key).toContain("/sync/" + owner.vaultId + "/v3/");
    expect(key).toContain("/" + file.root.blobId + "/");
    expect(objects.get(key)?.equals(file.root.bytes)).toBe(true);
    const uploaded = reply === "checksum" ? ["PUT " + key] : ["PUT " + key, "GET " + key];
    expect(calls).toEqual(uploaded);
    expect(await commit(writer, mutation(file))).toMatchObject({
      results: [{ status: "accepted" }],
    });
    await expectCiphertext(peer.direct(file.root.blobId, file.entryId, 1), file.root);
    expect(calls).toEqual([...uploaded, "GET " + key]);
  },
);

it("rejects a same-size S3 read-back mismatch before publication", async () => {
  const { owner, peer, calls, objects } = await bucket("corrupt");
  const writer = await hello(owner);
  const file = plan();
  expect(await json(owner.begin(file), 409)).toMatchObject({ error: "stored_object_mismatch" });
  expect(await commit(writer, mutation(file))).toMatchObject({ results: [{ status: "rejected" }] });
  expect(await states(writer)).toMatchObject({ targetCursor: 0, entries: [] });
  expect((await peer.direct(file.root.blobId, file.entryId, 1)).status).toBe(409);
  const [key] = objects.keys();
  expect(calls).toEqual(["PUT " + key, "GET " + key]);
});

it("recovers a completed S3 PUT when its HTTP connection closes before the response", async () => {
  const fixture = await bucket("disconnect");
  const file = await verifyStorageRecovery(fixture);
  const [key] = fixture.objects.keys();
  expect(key).toContain("/" + file.root.blobId + "/");
  expect(fixture.calls).toEqual(["PUT " + key, "GET " + key, "GET " + key]);
});
