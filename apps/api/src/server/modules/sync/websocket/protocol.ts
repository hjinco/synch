import type { ZodError } from "zod";
import { clientControlMessageSchema } from "../../../features/sync-coordinator/application/dto/protocol";
import type { SessionErrorMessage } from "../../../features/sync-coordinator/application/dto/types";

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
	if (typeof frame !== "string") {
		return frameError("invalid_message", "binary websocket messages are not supported");
	}
	let value: unknown;
	try {
		value = JSON.parse(frame);
	} catch {
		return frameError("invalid_json", "websocket message must be valid json");
	}
	const parsed = parseClientControlMessage(value);
	return parsed.success ? parsed.data : frameError("invalid_message", formatClientControlMessageError(parsed.error));
}

function frameError(code: string, message: string): SessionErrorMessage {
	return { type: "session_error", code, message };
}
