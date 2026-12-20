import type { BlobRow } from "../../domain/blobs/model";
import type { Allocation, ObjectSpec, StoredObject } from "../../domain/blobs/v3-objects";

export type ObjectEdge = {
  parentId: string;
  childId: string;
  declarationBatch: number;
  createdHere: boolean;
};

export type PendingWrite = ObjectSpec & {
  generation: string;
  rootGeneration: string;
  checksum: Uint8Array;
  ioUntil: number;
  startedAt: number;
};

export type StoredMember = Pick<
  BlobRow,
  "blobId" | "kind" | "sizeBytes" | "ioUntil" | "ownerEntryId"
> & {
  createdHere: boolean;
  state: string;
  pageMembers: number | null;
};

export interface V3ObjectStore {
  hasMember(parentId: string, childId: string): boolean;
  lastMember(parentId: string): { batch: number; childId: string } | null;
  batch(parentId: string, batch: number): StoredMember[];
  pinWrite(write: PendingWrite): boolean;
  dueWrites(now: number, limit: number): PendingWrite[];
  nextWriteAt(): number | null;
  deferWrite(write: PendingWrite, until: number): boolean;
  read(blobId: string): StoredObject | null;
  insert(object: Allocation, rootGeneration: string, now: number, checksum?: Uint8Array): boolean;
  readMany(blobIds: readonly string[]): Map<string, StoredObject>;
  insertChildren(objects: readonly Allocation[], rootGeneration: string, now: number): boolean;
  revive(blobIds: readonly string[]): void;
  addEdges(edges: readonly ObjectEdge[]): void;
  ownsPage(rootId: string, pageId: string): boolean;
  declaredPageMembers(rootId: string): number;
  countChildren(parentId: string): number;
  pageComplete(pageId: string, entryId: string, expectedMembers: number): boolean;
  confirm(blobId: string, checksum: Uint8Array, now: number): void;
  clearWrite(
    blobId: string,
    generation: string,
    observedUntil: number,
    resetChecksum?: boolean,
  ): boolean;
  discardRejectedBlock(transferId: string, write: PendingWrite): void;
}
