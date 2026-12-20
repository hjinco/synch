import type { ClientSocketMessage } from "./requests";

export interface CoordinatorSocketMessageHandler {
  handle(connectionId: string, message: ClientSocketMessage): Promise<void>;
  handleDisconnect(connectionId: string): void;
}
