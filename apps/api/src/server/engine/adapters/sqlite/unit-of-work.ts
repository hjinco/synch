import { SqliteLeaseStore } from "./lease-store";
import { SqliteReceiptStore } from "./receipt-store";
import { SqliteV3ObjectStore } from "./v3-object-store";
import { SqliteUploadStore } from "./upload-store";
import type {
  CoordinatorStores,
  CoordinatorUnitOfWork,
} from "../../application/ports/unit-of-work";
import { CoordinatorBlobReferenceStore, CoordinatorBlobStore } from "./blob-store";
import { CoordinatorBlobGcQueries } from "./blob-gc-queries";
import { CoordinatorStateStore } from "./coordinator-state-store";
import { CoordinatorEntryStore } from "./entry-store";
import { CoordinatorEntryVersionStore } from "./entry-version-store";
import { CoordinatorLocalVaultConnectionStore } from "./local-vault-connection-store";
import type { CoordinatorStorageHandle } from "./storage-handle";
import { SqliteMaintenanceJobStore } from "./maintenance-job-store";

export class SqliteCoordinatorUnitOfWork implements CoordinatorUnitOfWork {
  readonly stores: CoordinatorStores;
  constructor(
    private readonly handle: CoordinatorStorageHandle,
    private readonly onSummaryRequested?: (dueAt: number) => void,
  ) {
    this.stores = createStores(handle);
  }
  run<T>(operation: (stores: CoordinatorStores) => T extends PromiseLike<unknown> ? never : T): T {
    let summaryAt: number | null = null;
    const result = this.handle.db.transaction((tx) => {
      // Raw queries use the same physical connection and therefore the same transaction.
      const stores = createStores({
        db: tx,
        exec: this.handle.exec.bind(this.handle),
      });
      const result = operation(stores);
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        "then" in result
      ) {
        throw new TypeError("coordinator transactions must be synchronous");
      }
      summaryAt = stores.maintenance.summaryRequestedAt;
      return result;
    });
    // A coalesced request still matters to an in-flight flush. Notify
    // only after commit, never on a rolled-back write.
    if (summaryAt !== null) this.onSummaryRequested?.(summaryAt);
    return result;
  }
}
function createStores(handle: CoordinatorStorageHandle) {
  return {
    maintenance: new SqliteMaintenanceJobStore(handle),
    entries: new CoordinatorEntryStore(handle),
    versions: new CoordinatorEntryVersionStore(handle),
    blobs: new CoordinatorBlobStore(handle),
    objects: new SqliteV3ObjectStore(handle),
    uploads: new SqliteUploadStore(handle),
    leases: new SqliteLeaseStore(handle),
    receipts: new SqliteReceiptStore(handle),
    state: new CoordinatorStateStore(handle),
    connections: new CoordinatorLocalVaultConnectionStore(handle),
    gc: new CoordinatorBlobGcQueries(handle),
    blobReferences: new CoordinatorBlobReferenceStore(handle),
  } satisfies CoordinatorStores;
}
