export class VaultAccessError extends Error {
	constructor(
		readonly status: 403 | 503,
		readonly code: "sharing_suspended" | "vault_access_denied" | "sync_paused",
		message: string,
	) {
		super(message);
	}
}

export class StaleSocketSessionError extends Error {
	constructor() {
		super("invalid_token");
	}
}

export class SyncCoordinatorApplicationError extends Error {
	readonly name = "SyncCoordinatorApplicationError";

	constructor(
		readonly code: string,
		readonly details: Record<string, unknown> = {},
	) {
		super(code);
	}
}

export class EntrySyncRequestError extends Error {
	constructor(
		readonly code: "cursor_ahead_of_server" | "invalid_cursor_range",
		message: string,
	) {
		super(message);
		this.name = "EntrySyncRequestError";
	}
}

export function checkCursor(cursor: number, currentCursor: number): void {
	if (cursor > currentCursor) {
		throw new EntrySyncRequestError(
			"cursor_ahead_of_server",
			"Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
		);
	}
}
