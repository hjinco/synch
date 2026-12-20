import { testId } from "../helpers/uuid";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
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

      const payload = Buffer.alloc(64 * 1024, 7);
      const endpoint = `/v1/vaults/${vaultId}/blobs/${testId("sigterm")}`;
      const req = httpRequest(first.baseUrl + endpoint, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-length": payload.length,
          "x-blob-size": payload.length,
        },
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
      expect(res.statusCode).toBe(201);
      expect(await exited).toEqual([0, null]);

      const second = await bootSubprocessServer(dataDir);
      onTestFinished(() => killAndWaitForExit(second.child));
      const { token: renewed } = await second.api.issueSyncToken(
        sessionCookie,
        vaultId,
        testId("device-b"),
      );
      const downloaded = await fetch(second.baseUrl + endpoint, {
        headers: { authorization: `Bearer ${renewed}` },
      });
      expect(downloaded.status).toBe(200);
      expect(Buffer.from(await downloaded.arrayBuffer()).equals(payload)).toBe(true);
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
      const sizes = [6, 10, 11, 11, 16].map((mb) => mb * 1024 * 1024);
      const responses = await Promise.all(
        sizes.map(
          (size, i) =>
            new Promise<number | null>((resolve, reject) => {
              const req = httpRequest(
                `${first.baseUrl}/v1/vaults/${vaultId}/blobs/${testId("interrupted-" + i)}`,
                {
                  method: "PUT",
                  headers: {
                    authorization: `Bearer ${token}`,
                    "content-length": size,
                    "x-blob-size": size,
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
      // Retry the same blob IDs with complete bodies, in parallel, at a bounded rate.
      await Promise.all(
        sizes.map(async (size, i) => {
          const payload = Buffer.alloc(size, i + 1);
          const url = `${second.baseUrl}/v1/vaults/${vaultId}/blobs/${testId("interrupted-" + i)}`;
          await new Promise<void>((resolve, reject) => {
            const req = httpRequest(
              url,
              {
                method: "PUT",
                headers: {
                  authorization: `Bearer ${retryToken}`,
                  "x-blob-size": size,
                  "content-length": size,
                },
              },
              (res) => {
                res.resume();
                res.on("end", () =>
                  res.statusCode === 201
                    ? resolve()
                    : reject(new Error(`upload status ${res.statusCode}`)),
                );
              },
            );
            let offset = 0;
            const timer = setInterval(() => {
              if (req.writableNeedDrain) return;
              const end = Math.min(offset + 256 * 1024, size);
              req.write(payload.subarray(offset, end));
              offset = end;
              if (offset === size) {
                clearInterval(timer);
                req.end();
              }
            }, 10);
            req.on("error", reject);
            req.on("close", () => clearInterval(timer));
          });
          const downloaded = await fetch(url, {
            headers: { authorization: `Bearer ${retryToken}` },
          });
          expect(downloaded.status).toBe(200);
          expect(Buffer.from(await downloaded.arrayBuffer()).equals(payload)).toBe(true);
        }),
      );
    },
    40_000,
  );
});
