import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import {
  BlobTransferService,
  CoordinatorClient,
  VerifySyncTokenService,
  createRequestTokenVerifier,
  mapSyncAccessApplicationError,
  registerBlobTransferRoutes,
  registerCoordinatorProxyRoutes,
} from "../../src/server/modules/sync";
import { onError } from "../../src/server/http/errors";
import { testId } from "../helpers/uuid";

const vault = "/v1/vaults/" + testId("vault");
const blob = testId("blob");
const transfer = "/v1/sync/transfers/" + testId("transfer");
const root = "/v1/sync/roots/" + testId("root");

it.each([
  ["GET", vault + "/socket"],
  ["GET", vault + "/blobs/" + blob],
  ["PUT", vault + "/blobs/" + blob],
  ["PUT", "/v1/sync/transfers/batch"],
  ["PUT", transfer],
  ["PUT", transfer + "/members/" + blob + "/0"],
  ["PUT", transfer + "/objects/" + blob],
  ["GET", transfer],
  ["POST", transfer + "/seal"],
  ["POST", transfer + "/renew"],
  ["DELETE", transfer],
  ["POST", "/v1/sync/roots/batch"],
  ["GET", root + "/objects/" + blob],
  ["GET", root + "/members"],
  ["PUT", root + "/reads/" + testId("read")],
  ["DELETE", root + "/reads/" + testId("read")],
])("%s %s requires a sync token before coordinator or storage access", async (method, path) => {
  const backend = vi.fn((): never => {
    throw new Error("Unexpected access without a sync token");
  });
  const verifier = new VerifySyncTokenService({ verifySyncToken: backend });
  const requestVerifier = createRequestTokenVerifier(verifier);
  const blobs = new BlobTransferService(
    verifier,
    { stageBlob: backend, abortStagedBlob: backend, canReadBlob: backend },
    { upload: backend, download: backend },
    { blobObjectKey: backend },
  );
  const app = new Hono();
  registerBlobTransferRoutes(app, { uploadBlob: blobs, downloadBlob: blobs });
  registerCoordinatorProxyRoutes(app, {
    syncTokenVerifier: requestVerifier,
    transferVerifier: requestVerifier,
    coordinatorClient: new CoordinatorClient({ getByName: backend }),
  });
  app.onError((error, c) => mapSyncAccessApplicationError(error) ?? onError(error, c));

  const response = await app.request(path, {
    method,
    ...(method === "PUT" && path.startsWith(vault)
      ? { headers: { "x-blob-size": "1" }, body: "a" }
      : {}),
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    error: "unauthorized",
    message: "missing sync token",
  });
  expect(backend).not.toHaveBeenCalled();
});
