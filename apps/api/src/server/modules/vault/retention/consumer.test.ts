import type { QueueDelivery } from "../../../platform/queue";
import { describe, expect, it, vi } from "vitest";

import type { VaultRetentionEmailMessage } from "../queue-messages";
import type { RetentionEmailSender } from "./email";
import { VaultRetentionEmailConsumer } from "./consumer";

const DELETED_AT = Date.UTC(2026, 7, 14, 12);

function queueMessage(
  overrides?: Partial<VaultRetentionEmailMessage["notice"]>,
): QueueDelivery<VaultRetentionEmailMessage> {
  return {
    body: {
      type: "vault_retention_email",
      vaultId: "vault-1",
      deletedAt: DELETED_AT,
      notice: {
        vaultName: "Work",
        ownerEmail: "owner@example.com",
        lastCommitAt: null,
        ...overrides,
      },
    },
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

describe("VaultRetentionEmailConsumer", () => {
  it("sends and acknowledges deletion notices", async () => {
    const email = { send: vi.fn(async () => {}) };
    const message = queueMessage();

    await new VaultRetentionEmailConsumer({ send: email.send }).handleMessage(message);

    expect(email.send).toHaveBeenCalledWith(expect.objectContaining({ to: "owner@example.com" }));
    expect(message.ack).toHaveBeenCalledOnce();
  });

  it("escapes HTML special characters in vault names when rendering HTML", async () => {
    const send = vi.fn<RetentionEmailSender["send"]>(async () => {});
    const vaultName = `R&D <script>"test" & 'notes'</script>`;
    const message = queueMessage({ vaultName });

    await new VaultRetentionEmailConsumer({ send }).handleMessage(message);

    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0]?.[0];
    expect(sent).toBeDefined();
    expect(sent?.subject).toContain(vaultName);
    expect(sent?.text).toContain(vaultName);
    expect(sent?.html).toContain(
      "R&amp;D &lt;script&gt;&quot;test&quot; &amp; &#39;notes&#39;&lt;/script&gt;",
    );
    expect(sent?.html).not.toContain("<script>");
    expect(message.ack).toHaveBeenCalledOnce();
  });

  it("retries on delivery failure or missing configuration", async () => {
    const failing = queueMessage();
    await new VaultRetentionEmailConsumer({
      send: vi.fn(async () => {
        throw new Error("email unavailable");
      }),
    }).handleMessage(failing);
    expect(failing.retry).toHaveBeenCalledOnce();

    const missing = queueMessage();
    await new VaultRetentionEmailConsumer({
      send: vi.fn(async () => {
        throw new Error("not configured");
      }),
    }).handleMessage(missing);
    expect(missing.retry).toHaveBeenCalledOnce();
  });
});
