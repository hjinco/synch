import { testId } from "../helpers/uuid";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
import { createApiRequest } from "../helpers/api-client";
import { beginHeaders, json, object, plan, transferClient } from "../helpers/v3-client";
import {
  signUpAndCreateVault,
  listPublicFiles,
  waitForHealth,
  bootSubprocessServer,
  killAndWaitForExit,
  connectSocket,
  sendHello,
} from "./harness";

describe("self-hosted Bun runtime: end-to-end sync", () => {
  it.skipIf(process.platform === "win32")(
    "finishes an active upload across repeated SIGTERM signals",
    async () => {
      const dataDir = mkdtempSync(path.join(tmpdir(), "synch-sigterm-"));
      onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
      const first = await bootSubprocessServer(dataDir);
      onTestFinished(() => killAndWaitForExit(first.child));
      const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
      const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
      const device = await connectSocket(first.baseUrl, vaultId, token);
      onTestFinished(() => device.terminate());
      await sendHello(device, "hello");

      const file = plan({ ...object("block", 64 * 1024), blobId: testId("sigterm") });
      const payload = Buffer.from(file.root.bytes);
      const headers = await beginHeaders(file);
      const endpoint = `/v1/sync/transfers/${file.transferId}`;
      const req = httpRequest(first.baseUrl + endpoint, {
        method: "PUT",
        headers: { ...headers, authorization: `Bearer ${token}`, "content-length": payload.length },
      });
      onTestFinished(() => {
        req.destroy();
      });
      const response = once(req, "response");
      req.write(payload.subarray(0, -1));
      await expect.poll(() => readdirSync(path.join(dataDir, "blobs", ".uploads"))).toHaveLength(1);

      const closed = once(device, "close");
      const exited = once(first.child, "exit");
      first.child.kill("SIGTERM");
      expect((await closed)[0]).toBe(1012);
      first.child.kill("SIGTERM");
      req.end(payload.subarray(-1));
      const [res] = await response;
      res.resume();
      expect(res.statusCode).toBe(200);
      expect(await exited).toEqual([0, null]);

      const second = await bootSubprocessServer(dataDir);
      onTestFinished(() => killAndWaitForExit(second.child));
      const { token: renewed } = await second.api.issueSyncToken(
        sessionCookie,
        vaultId,
        testId("device-a"),
      );
      const client = transferClient(
        createApiRequest(second.baseUrl, (r) => fetch(r)),
        renewed,
      );
      expect(await json(client.status(file))).toMatchObject({ phase: "sealed" });
    },
  );

  it.each(["timeout", "disconnect"] as const)(
    "survives five concurrent upload failures (%s), then retries after restart",
    async (mode) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), "synch-interrupted-upload-"));
      onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
      const first = await bootSubprocessServer(dataDir, {
        REQUEST_TIMEOUT_MS: "2000",
        SYNC_TOKEN_TTL_SECONDS: "2",
      });
      onTestFinished(() => killAndWaitForExit(first.child));
      const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
      const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
      const device = await connectSocket(first.baseUrl, vaultId, token);
      onTestFinished(() => device.close());
      await sendHello(device, "hello");
      // Internal compensation and administrator repair stay private in self-hosting.
      expect(
        (
          await fetch(`${first.baseUrl}/internal/v1/vaults/${vaultId}/blobs/interrupted-0/stage`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);
      expect(
        (await fetch(`${first.baseUrl}/admin/v1/vaults/${vaultId}/sync-repair`, { method: "POST" }))
          .status,
      ).toBe(404);
      const sizes = [2, 3, 4, 5, 6].map((mb) => mb * 1024 * 1024);
      const files = sizes.map((size, i) =>
        plan({ ...object("block", size), blobId: testId("interrupted-" + i) }),
      );
      const headerList = await Promise.all(files.map((file) => beginHeaders(file)));
      const responses = await Promise.all(
        files.map(
          (file, i) =>
            new Promise<number | null>((resolve, reject) => {
              const req = httpRequest(
                `${first.baseUrl}/v1/sync/transfers/${file.transferId}`,
                {
                  method: "PUT",
                  headers: {
                    ...headerList[i],
                    authorization: `Bearer ${token}`,
                    "content-length": file.root.sizeBytes,
                  },
                },
                (res) => {
                  res.resume();
                  res.on("end", () => resolve(res.statusCode!));
                },
              );
              const timer = setInterval(() => req.write(Buffer.alloc(1024)), 50);
              const disconnectTimer =
                mode === "disconnect" ? setTimeout(() => req.destroy(), 200) : undefined;
              req.on("error", (error: NodeJS.ErrnoException) => {
                if (mode === "disconnect") resolve(null);
                else if (error.code !== "ECONNRESET") reject(error);
              });
              req.on("close", () => {
                clearInterval(timer);
                clearTimeout(disconnectTimer);
              });
            }),
        ),
      );
      expect(responses).toEqual(sizes.map(() => (mode === "timeout" ? 408 : null)));
      await waitForHealth(first.baseUrl);
      expect(first.child.exitCode).toBeNull();
      // The failed attempts must remove incomplete files before restart.
      await expect.poll(() => listPublicFiles(path.join(dataDir, "blobs"))).toEqual([]);
      await expect.poll(() => readdirSync(path.join(dataDir, "blobs", ".uploads"))).toEqual([]);
      // Failed uploads retain their quota reservation until staged-blob GC.
      const { token: observerToken } = await first.api.issueSyncToken(
        sessionCookie,
        vaultId,
        testId("observer"),
      );
      const observer = await connectSocket(first.baseUrl, vaultId, observerToken);
      onTestFinished(() => observer.close());
      expect(await sendHello(observer, "observer-hello")).toMatchObject({
        storageStatus: { storageUsedBytes: sizes.reduce((sum, size) => sum + size, 0) },
      });
      await killAndWaitForExit(first.child);
      const second = await bootSubprocessServer(dataDir);
      onTestFinished(() => killAndWaitForExit(second.child));
      const { token: retryToken } = await second.api.issueSyncToken(
        sessionCookie,
        vaultId,
        testId("device-a"),
      );
      const client = transferClient(
        createApiRequest(second.baseUrl, (r) => fetch(r)),
        retryToken,
      );
      // Retry the same transfers with complete bodies, in parallel, at a bounded rate.
      await Promise.all(
        files.map(async (file, i) => {
          const payload = Buffer.from(file.root.bytes);
          const url = `${second.baseUrl}/v1/sync/transfers/${file.transferId}`;
          await new Promise<void>((resolve, reject) => {
            const req = httpRequest(
              url,
              {
                method: "PUT",
                headers: {
                  ...headerList[i],
                  authorization: `Bearer ${retryToken}`,
                  "content-length": payload.length,
                },
              },
              (res) => {
                res.resume();
                res.on("end", () =>
                  res.statusCode === 200
                    ? resolve()
                    : reject(new Error(`upload status ${res.statusCode}`)),
                );
              },
            );
            let offset = 0;
            const timer = setInterval(() => {
              if (req.writableNeedDrain) return;
              const end = Math.min(offset + 256 * 1024, payload.length);
              req.write(payload.subarray(offset, end));
              offset = end;
              if (offset === payload.length) {
                clearInterval(timer);
                req.end();
              }
            }, 10);
            req.on("error", reject);
            req.on("close", () => clearInterval(timer));
          });
          expect(await json(client.status(file))).toMatchObject({ phase: "sealed" });
        }),
      );
    },
    40_000,
  );
});
