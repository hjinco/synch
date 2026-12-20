import { createKeyTransferReceiver } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "bun:test";
import { SharingManager, type StoredKeyReceiver } from "./manager";
import type { SharingClient, VaultKeyRequest } from "./client";

describe("recipient key verification", () => {
  it("replaces an unsent legacy receiver and reuses its replacement after a network error", async () => {
    let saved: StoredKeyReceiver | null = {
      id: "old",
      publicKey: "legacy",
      privateKey: "legacy",
      expiresAt: Date.now() + 60000,
    };
    const start = vi.fn().mockRejectedValue(new Error("offline"));
    const manager = new SharingManager(
      {
        apiBaseUrl: "https://api.example.com",
        start,
      } as unknown as SharingClient,
      "user",
      {
        read: async () => saved,
        write: async (_, value) => {
          saved = value;
        },
      },
    );
    expect(await manager.localRequest("vault")).toBeNull();
    await expect(manager.begin("vault")).rejects.toThrow("offline");
    expect(saved?.id).not.toBe("old");
    const replacement = saved;
    await expect(manager.begin("vault")).rejects.toThrow("offline");
    expect(saved).toEqual(replacement);
    expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  });

  it("rejects a server-substituted public key and a request without a local receiver", async () => {
    const receiver: StoredKeyReceiver = {
      id: "request",
      ...createKeyTransferReceiver(),
      expiresAt: Date.now() + 60000,
    };
    const request = {
      id: "request",
      vaultId: "vault",
      userId: "user",
      publicKey: "server substituted key",
      expiresAt: receiver.expiresAt,
      status: "pending",
    } as VaultKeyRequest;
    const client = {
      apiBaseUrl: "https://api.example.com",
      getRequest: vi.fn(async () => request),
    } as unknown as SharingClient;
    let saved: StoredKeyReceiver | null = receiver;
    const manager = new SharingManager(client, "user", {
      read: async () => saved,
      write: async () => {},
    });
    await expect(manager.recipientVerificationCode("vault")).rejects.toThrow(
      "does not match",
    );
    saved = null;
    await expect(manager.recipientVerificationCode("vault")).rejects.toThrow(
      "this device",
    );
    expect(client.getRequest).toHaveBeenCalledTimes(1);
  });
});
