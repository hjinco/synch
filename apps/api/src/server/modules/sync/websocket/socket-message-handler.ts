import type { ClientControlMessage } from "./requests";

export interface CoordinatorSocketMessageHandler {
	handle(connectionId: string, message: ClientControlMessage): Promise<void>;
	handleDisconnect(connectionId: string): void;
}
