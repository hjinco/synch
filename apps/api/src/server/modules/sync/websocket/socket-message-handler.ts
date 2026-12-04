import type { ClientControlMessage } from "../../../features/sync-coordinator/application/dto/protocol";

export interface CoordinatorSocketMessageHandler {
	handle(connectionId: string, message: ClientControlMessage): Promise<void>;
	handleDisconnect(connectionId: string): void;
}
