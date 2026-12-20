import type { ZodError } from "zod";
import { requiresClientUpdate, UPDATE_REQUIRED_CLOSE_CODE } from "../../plugin-version";
import type { SocketGateway } from "./socket-gateway";
import type { SessionErrorMessage } from "./responses";
import { clientControlMessageSchema, legacyHelloMessageSchema } from "./requests";
import { decodeBlockCommit, invalidFileRequest } from "../v3/socket-files";

// Legacy plugins check their version over HTTP. Use the last release with
// this hello format as the compatibility ceiling for session revalidation.
const lastLegacyPlugin = { type: "obsidian-plugin", version: "0.7.0" } as const;

export function parseClientControlMessage(value: unknown) {
	return clientControlMessageSchema.safeParse(value);
}

export function formatClientControlMessageError(error: ZodError): string {
	const issue = error.issues[0];
	if (!issue) {
		return "invalid websocket message";
	}

	const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
	return `${path}${issue.message}`;
}

export function decodeSocketMessage(frame: string | null | ArrayBuffer) {
	if (typeof frame !== "string") return frame ? decodeBlockCommit(frame) : invalidFileRequest(null);
	let value: unknown;
	try {
		value = JSON.parse(frame);
	} catch {
		return frameError("invalid_json", "websocket message must be valid json");
	}
	const parsed = parseClientControlMessage(value);
	if (parsed.success) return parsed.data;
	if (parsed.error.issues.some(({ path }) => path[0] === "clientType" || path[0] === "clientVersion")) {
		return { type: "update_required", legacyHello: legacyHelloMessageSchema.safeParse(value).data } as const;
	}
	if (value && typeof value === "object" && "type" in value &&
		(value.type === "get_object" || value.type === "put_block_commit")) return invalidFileRequest(value, value.type);
	return frameError("invalid_message", formatClientControlMessageError(parsed.error));
}

export function decodeSocketRequest(
	gateway: Pick<SocketGateway, "closeSocket" | "sendSocketMessage" | "readSocketSession">,
	connectionId: string,
	frame: string | null | ArrayBuffer,
) {
	const parsed = decodeSocketMessage(frame);
	switch (parsed.type) {
		case "update_required":
			if (parsed.legacyHello && gateway.readSocketSession(connectionId)?.helloPending) {
				if (!requiresClientUpdate(lastLegacyPlugin)) {
					return {
						...parsed.legacyHello,
						clientType: lastLegacyPlugin.type,
						clientVersion: lastLegacyPlugin.version,
					};
				}
				// Legacy plugins retry 4406 indefinitely unless paused first.
				gateway.sendSocketMessage(connectionId, {
					type: "session_error",
					code: "sync_paused",
					message: "Please update Synch to continue syncing.",
				});
			}
			gateway.closeSocket(connectionId, UPDATE_REQUIRED_CLOSE_CODE, "update_required");
			return null;
		case "session_error":
		case "put_block_commit_result":
		case "get_object_failed":
			gateway.sendSocketMessage(connectionId, parsed);
			return null;
		default:
			return parsed;
	}
}

function frameError(code: string, message: string): SessionErrorMessage {
	return { type: "session_error", code, message };
}
