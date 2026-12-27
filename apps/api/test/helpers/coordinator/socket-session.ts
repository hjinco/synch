import type { SocketSession } from "../../../src/server/engine";
import { testId } from "../uuid";

export function testSession(
	overrides: Partial<SocketSession> = {},
): SocketSession {
	return {
		userId: "user-1",
		vaultId: testId("vault-1"),
		localVaultId: testId("local-vault-1"),
		displayName: "User",
		sid: "sid-1",
		authExpiresAt: Number.MAX_SAFE_INTEGER,
		wantsStorageStatus: false,
		wantsPresence: false,
		presenceEntryId: null,
		presenceWatchEntryIds: [],
		...overrides,
	};
}
