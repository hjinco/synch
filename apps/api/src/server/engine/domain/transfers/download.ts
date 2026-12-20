import { canonicalId } from "../identity";

export const READ_LEASE_MS = 15 * 60_000;

export type RevisionRef = { rootId: string; entryId: string; revision: number };
export type ManifestRead = { rootId: string; readId: string };
type ReadCursor = { rootId: string; parentId: string; batch: number };
export type MemberQuery = ManifestRead & { parentId?: string; after?: ReadCursor };
export type ObjectQuery =
  | (RevisionRef & { objectId: string; readId?: never; pageId?: never })
  | (ManifestRead & { objectId: string; pageId?: string; entryId?: never; revision?: never });

export function validRevision(ref: RevisionRef) {
  return (
    canonicalId(ref.entryId) &&
    canonicalId(ref.rootId) &&
    Number.isSafeInteger(ref.revision) &&
    ref.revision > 0
  );
}
