import type { EntryAuthor } from "../replication/types";

export type SocketSessionIdentity = Pick<EntryAuthor, "userId" | "localVaultId">;

export type SocketAuthorization = EntryAuthor & {
  sid: string;
  accessVersion?: number;
};

export function sameSocketAuthorization(a: SocketAuthorization, b: SocketAuthorization): boolean {
  return (
    a.userId === b.userId &&
    a.sid === b.sid &&
    a.vaultId === b.vaultId &&
    a.localVaultId === b.localVaultId &&
    (a.accessVersion ?? 1) === (b.accessVersion ?? 1)
  );
}

/** A local vault may have only one active sync connection per user. */
export function shouldReplaceSocketSession(
  existing: SocketSessionIdentity,
  incoming: SocketSessionIdentity,
): boolean {
  return existing.userId === incoming.userId && existing.localVaultId === incoming.localVaultId;
}
