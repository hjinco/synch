import { testId } from "../helpers/uuid";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import * as schema from "../../src/server/db/d1";
import { createSharingStore } from "../../src/server/modules/sharing/storage";
import community from "../../src/deploy/targets/cloudflare-community/worker";
import managed from "../../src/deploy/targets/cloudflare-managed/worker";
import { SHARING_REFRESH_CRON } from "../../src/deploy/runtimes/cloudflare/sharing-refresh";
import { createScheduledController } from "cloudflare:test";
import {
  SYNC_WEBSOCKET_PROTOCOL,
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
} from "../../src/server/modules/sync";
import { apiRequest, issueSyncToken, signUpAccount, signUpAndCreateVault } from "../helpers/api";

describe("scheduled sharing refresh", () => {
  it.each([true, false])(
    "retries durable revocations without a management request (self-hosted=%s)",
    async (selfHosted) => {
      const owner = await signUpAndCreateVault();
      const member = await signUpAccount();
      const db = createDb(env.DB);
      await db.insert(schema.member).values({
        id: crypto.randomUUID(),
        organizationId: owner.organizationId,
        userId: member.userId,
        role: "member",
        createdAt: new Date(),
      });
      await db.insert(schema.vaultMembership).values({
        vaultId: owner.vaultId,
        userId: member.userId,
        status: "active",
      });
      const token = await issueSyncToken(
        member.sessionCookie,
        owner.vaultId,
        testId("member-device"),
      );
      const response = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token.token}`,
        },
      });
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      socket.accept();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = createSharingStore(db);
        await store.removeOrganizationMember(owner.organizationId, member.userId);
        const tasks = await store.refreshes();
        expect(tasks).toHaveLength(1);
        const worker = selfHosted ? community : managed;
        const controller = createScheduledController({ cron: SHARING_REFRESH_CRON });
        await worker.scheduled(controller, {
          ...env,
          SYNC_COORDINATOR: {
            getByName: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
          } as unknown as typeof env.SYNC_COORDINATOR,
        });
        expect(await store.refreshes()).toEqual(tasks);
        const heartbeat = new Promise<unknown>((resolve) =>
          socket.addEventListener(
            "message",
            (event) => {
              resolve(JSON.parse(String(event.data)));
            },
            { once: true },
          ),
        );
        socket.send(JSON.stringify({ type: "heartbeat", requestId: "during-outage" }));
        expect(await heartbeat).toMatchObject({
          type: "heartbeat_ack",
          requestId: "during-outage",
        });
        const closed = new Promise<number>((resolve) =>
          socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
        );
        await worker.scheduled(controller, env);
        expect(await closed).toBe(1012);
        expect(await store.refreshes()).toEqual([]);
      } finally {
        log.mockRestore();
        if (socket.readyState === WebSocket.OPEN) socket.close();
      }
    },
  );

  it("drains a backlog larger than 100 sharing_refresh rows across multiple batches in one scheduled tick", async () => {
    const owner = await signUpAndCreateVault();
    const db = createDb(env.DB);
    const store = createSharingStore(db);
    const vaultIds = Array.from({ length: 120 }, () => crypto.randomUUID());
    for (let i = 0; i < vaultIds.length; i += 20) {
      const chunk = vaultIds.slice(i, i + 20);
      await db.insert(schema.vault).values(
        chunk.map((id, offset) => ({
          id,
          organizationId: owner.organizationId,
          name: `backlog-${i + offset}`,
          activeKeyVersion: 1,
        })),
      );
      await db.insert(schema.sharingRefresh).values(
        chunk.map((vaultId, offset) => ({
          vaultId,
          revision: `rev-${i + offset}`,
          createdAt: i + offset,
        })),
      );
    }
    expect(await store.refreshes()).toHaveLength(100);

    const refreshed: string[] = [];
    const controller = createScheduledController({ cron: SHARING_REFRESH_CRON });
    await community.scheduled(controller, {
      ...env,
      SYNC_COORDINATOR: {
        getByName: (name: string) => ({
          fetch: async () => {
            refreshed.push(name);
            return new Response(null, { status: 204 });
          },
        }),
      } as unknown as typeof env.SYNC_COORDINATOR,
    });

    expect(refreshed).toHaveLength(120);
    expect(await store.refreshes()).toEqual([]);
  });
});
