import type { TestVault } from "@synch/sync-testkit/account";
import type { SyncRequestDeps, SyncTokenResponse } from "@synch/sync-transport/access";

// Each benchmark device has a fixed account and remote vault. Match Obsidian's
// 15-second refresh margin so a transfer doesn't also measure issuing a token
// for every HTTP request. Both comparison checkouts use this same policy.
export function deviceTokens(
  remote: Pick<TestVault, "id" | "token">,
  localId: () => string,
  now = Date.now,
): Pick<SyncRequestDeps, "getSyncToken" | "invalidateSyncToken"> {
  let current:
    | { local: string; issued: Promise<SyncTokenResponse>; refreshAt?: number }
    | undefined;
  return {
    getSyncToken() {
      const local = localId();
      if (
        current?.local === local &&
        (current.refreshAt === undefined || now() < current.refreshAt)
      ) {
        return current.issued;
      }
      const issued: Promise<SyncTokenResponse> = remote
        .token(local)
        .then((token) => {
          if (
            token.localVaultId !== local ||
            token.vaultId !== remote.id ||
            !token.token ||
            !Number.isFinite(token.expiresAt)
          ) {
            throw new Error("Invalid benchmark sync token");
          }
          // Invalidation detaches a pending request without disturbing its callers.
          if (current?.issued === issued) current.refreshAt = (token.expiresAt - 15) * 1000;
          return token;
        })
        .catch((error) => {
          if (current?.issued === issued) current = undefined;
          throw error;
        });
      current = { local, issued };
      return issued;
    },
    invalidateSyncToken() {
      current = undefined;
    },
  };
}
