import { Hono } from "hono";
import { z } from "zod";
import type { EntrySession, VaultOperations } from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { readSyncTokenFromRequest } from "../access/request-auth";
import { batchItems, requireEmpty, uploadBody, type UploadSource } from "./upload-source";
import { downloadBatch } from "./download-batch";
import { children } from "./fields";
import { parse, decimal, uploadObject, uploadPlan } from "./headers";
import { cursor, emptyBody, jsonBody, nextCursor, query, transferBoundary } from "./request";

export type TransferOperations = Pick<
  VaultOperations,
  "admissions" | "prepareTransfer" | "uploads" | "downloads"
>;

const none = z.strictObject({});
const declaration = z.strictObject({ children });
const page = { parentId: uuid.optional(), after: cursor.optional() };
const pagePath = { pageId: uuid.optional() };
const revision = z.strictObject({ entryId: uuid, revision: z.int().positive() });
const objectPath = z.union([
  z.strictObject({ entryId: uuid, revision: decimal }),
  z.strictObject({ readId: uuid, ...pagePath }),
]);

type Arrival = ReturnType<ReturnType<TransferOperations["admissions"]["start"]>["forAuthor"]>;
type Routes = Hono<{
  Bindings: { uploadSource?: UploadSource };
  Variables: { author: EntrySession; arrival: Arrival };
}>;

export function createTransferRoutes(ops: TransferOperations) {
  const routes: Routes = new Hono();
  for (const path of ["/transfers/*", "/roots/*"]) {
    routes.use(path, transferBoundary, async (c, next) => {
      const request = c.req.raw;
      // Hono routes HEAD through GET. Never open a download lease for it.
      if (request.method === "HEAD") return c.body(null, 405);
      const arrival = ops.admissions.start();
      try {
        const author = await ops.prepareTransfer(readSyncTokenFromRequest(request));
        c.set("author", author);
        c.set("arrival", arrival.forAuthor(author));
      } finally {
        arrival.finish();
      }
      await next();
    });
  }
  registerUploads(routes, ops.uploads);
  registerDownloads(routes, ops);
  return routes;
}

const transferPath = "/transfers/:transferId";

function registerUploads(routes: Routes, uploads: TransferOperations["uploads"]) {
  routes.put("/transfers/batch", async (c) => {
    const { raw } = c.req;
    query(raw, none);
    const results = await uploads.putBatch(
      c.get("author"),
      (signal) => batchItems(raw, signal, c.env?.uploadSource),
      raw.signal,
      c.get("arrival").stopped,
    );
    return c.json({ results });
  });

  const path = transferPath;
  routes.put(path, async (c) => {
    const { raw } = c.req;
    query(raw, none);
    const plan = uploadPlan(raw, parse(uuid, c.req.param("transferId")));
    const { stopped } = c.get("arrival");
    const author = c.get("author");
    if (plan.root.kind !== "block" || plan.reuseRoot) {
      return uploads.watchReservation(
        author,
        plan.transferId,
        async (current) => {
          await requireEmpty(raw, c.env?.uploadSource);
          return c.json(await uploads.begin(author, plan, raw.signal, current));
        },
        stopped,
      );
    }
    const body = uploadBody(raw, plan.root.sizeBytes, c.env?.uploadSource);
    const result = await uploads.putBlock(author, plan, body, raw.signal, stopped);
    return c.json(result, result.phase === "open" ? 202 : 200);
  });

  routes.get(path, async (c) => {
    const transferId = parse(uuid, c.req.param("transferId"));
    c.get("arrival").check(transferId);
    const { parentId, after } = query(c.req.raw, z.strictObject(page));
    const result = await uploads.status(c.get("author"), {
      transferId,
      parentId,
      after: after && { transferId: after[0], parentId: after[1], batch: after[2] },
    });
    return c.json({ ...result, after: nextCursor(result.after) });
  });

  routes.put(`${path}/members/:parentId/:batch`, async (c) => {
    query(c.req.raw, none);
    const input = parse(
      z.object({ transferId: uuid, parentId: uuid, batch: decimal }),
      c.req.param(),
    );
    c.get("arrival").check(input.transferId);
    const author = c.get("author");
    return uploads.watchExisting(author, input.transferId, async (current) => {
      const { children } = await jsonBody(c.req.raw, declaration);
      return c.json(await uploads.declare(author, { ...input, children }, current));
    });
  });

  routes.put(`${path}/objects/:blobId`, async (c) => {
    const { transferId, blobId } = parse(
      z.object({ transferId: uuid, blobId: uuid }),
      c.req.param(),
    );
    c.get("arrival").check(transferId);
    const { pageId } = query(c.req.raw, z.strictObject(pagePath));
    const object = uploadObject(c.req.raw, transferId, blobId, pageId);
    const body = uploadBody(c.req.raw, object.sizeBytes, c.env?.uploadSource);
    const result = await uploads.put(c.get("author"), object, body, c.req.raw.signal);
    return c.json(result, result.objectState === "live" ? 200 : 202);
  });

  for (const action of ["renew", "seal"] as const) {
    routes.post(`${path}/${action}`, async (c) => {
      query(c.req.raw, none);
      const author = c.get("author");
      const id = parse(uuid, c.req.param("transferId"));
      c.get("arrival").check(id);
      return uploads.watchExisting(author, id, async (current) => {
        await emptyBody(c.req.raw);
        return c.json(await uploads[action](author, id, current));
      });
    });
  }

  routes.delete(path, async (c) => {
    query(c.req.raw, none);
    const id = parse(uuid, c.req.param("transferId"));
    const author = c.get("author");
    return uploads.watchReservation(
      author,
      id,
      async (current) => {
        await emptyBody(c.req.raw);
        // The first reservation may still be pending or may now exist.
        // A prior cancellation invalidates both cases.
        if (current() || current(true)) await uploads.cancel(author, id);
        return c.body(null, 204);
      },
      c.get("arrival").stopped,
    );
  });
}

function registerDownloads(routes: Routes, { downloads, admissions }: TransferOperations) {
  routes.post("/roots/batch", (c) => {
    query(c.req.raw, none);
    return downloadBatch(c.req.raw, c.get("author"), downloads);
  });

  const reads = "/roots/:rootId/reads/:readId";
  const readPath = z.object({ rootId: uuid, readId: uuid });
  routes.put(reads, async (c) => {
    query(c.req.raw, none);
    const ref = parse(readPath, c.req.param());
    c.get("arrival").check(ref.readId, ref.rootId);
    const author = c.get("author");
    return admissions.watchRead(author, ref, async (current) => {
      const source = await jsonBody(c.req.raw, revision, 1024);
      return c.json(await downloads.acquire(author, { ...ref, ...source }, current));
    });
  });

  routes.delete(reads, async (c) => {
    query(c.req.raw, none);
    const ref = parse(readPath, c.req.param());
    const author = c.get("author");
    return admissions.watchRead(author, ref, async (current) => {
      await emptyBody(c.req.raw);
      if (current() && !c.get("arrival").stopped(ref.readId, ref.rootId))
        await downloads.release(author, ref);
      return c.body(null, 204);
    });
  });

  routes.get("/roots/:rootId/members", async (c) => {
    const rootId = parse(uuid, c.req.param("rootId"));
    const { readId, parentId, after } = query(c.req.raw, z.strictObject({ readId: uuid, ...page }));
    c.get("arrival").check(readId, rootId);
    const result = await downloads.members(c.get("author"), {
      rootId,
      readId,
      parentId,
      after: after && { rootId: after[0], parentId: after[1], batch: after[2] },
    });
    return c.json({ ...result, after: nextCursor(result.after) });
  });

  routes.get("/roots/:rootId/objects/:objectId", async (c) => {
    const path = parse(z.object({ rootId: uuid, objectId: uuid }), c.req.param());
    const input = query(c.req.raw, objectPath);
    if ("readId" in input) c.get("arrival").check(input.readId, path.rootId);
    const { body, sizeBytes } = await downloads.get(
      c.get("author"),
      { ...path, ...input },
      c.req.raw.signal,
    );
    return new Response(body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(sizeBytes),
        "Cache-Control": "private, no-store",
      },
    });
  });
}
