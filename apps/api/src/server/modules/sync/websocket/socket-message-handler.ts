import type { ClientControlMessage } from "../../../engine";

export interface CoordinatorSocketMessageHandler {
	handle(connectionId: string, message: ClientControlMessage): Promise<void>;
	handleDisconnect(connectionId: string): void;
}
