import { expect, it } from "bun:test";
import type { VaultKeyRequest } from "./client";
import { transferContext, verifyRecipient } from "./request";

const request: VaultKeyRequest = {
  id: "request",
  vaultId: "vault",
  userId: "user",
  accessVersion: 7,
  publicKey: "device key",
  purpose: "enrollment",
  status: "pending",
  envelopeJson: null,
  approvedBy: null,
  createdAt: 1,
  expiresAt: 2,
};

it("binds the transfer to this request and grant version", () => {
  expect(transferContext(request)).toEqual({
    requestId: "request",
    vaultId: "vault",
    userId: "user",
    accessVersion: 7,
  });
});

it.each(["id", "vaultId", "userId", "publicKey"] as const)(
  "rejects a recipient mismatch in %s",
  (field) => {
    const other = { ...request, [field]: "other" };
    expect(() => verifyRecipient(other, "vault", "user", request)).toThrow("does not match");
  },
);
