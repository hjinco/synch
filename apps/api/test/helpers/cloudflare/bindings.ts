import { expect, vi } from "bun:test";
import { env } from "cloudflare:workers";
import type { ManagedEnv } from "../../../src/deploy/targets/cloudflare-managed/config";
import { createQueueConsumer, type QueueMessage } from "../../../src/deploy/targets/cloudflare-managed/queue";

export function recordingEmail() {
	const sent: EmailMessageBuilder[] = [];
	return {
		sent,
		async send(message: EmailMessage | EmailMessageBuilder) {
			if (!("subject" in message)) throw new Error("Expected a composed email");
			sent.push(message);
			return { messageId: crypto.randomUUID() };
		},
	};
}

export function recordingQueue<T>() {
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	const result = { metadata: { metrics } };
	return {
		metrics: async () => metrics,
		send: vi.fn(async (_body: T) => result),
		sendBatch: vi.fn(async (_batch: Iterable<MessageSendRequest<T>>) => result),
	} satisfies Queue<T>;
}

export async function deliverQueueMessage(body: QueueMessage, bindings: ManagedEnv = env) {
	const message = { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body, ack: vi.fn(), retry: vi.fn() };
	await createQueueConsumer(bindings).handleBatch({
		queue: "test",
		messages: [message],
		metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
		ackAll: vi.fn(),
		retryAll: vi.fn(),
	});
	expect(message.ack).toHaveBeenCalledTimes(1);
	expect(message.retry).not.toHaveBeenCalled();
}

// Maintenance jobs use only the named coordinator's HTTP endpoint.
export function coordinatorResponses(respond: (vaultId: string) => Response) {
	return {
		getByName: (vaultId: string) => ({ fetch: async () => respond(vaultId) }),
	} as unknown as typeof env.SYNC_COORDINATOR;
}

export const unavailableCoordinator = coordinatorResponses(() => new Response(null, { status: 503 }));
