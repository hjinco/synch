import { ne } from "drizzle-orm";
import * as schema from "../../../db/do";
import { deletionKey } from "../../domain/access/decisions";
import type { CoordinatorDb } from "./storage-handle";
import { dropHealthCountTriggers } from "./health-counts";

export function purgeCoordinatorState(db: CoordinatorDb): void {
  db.transaction((tx) => {
    dropHealthCountTriggers(tx);
    tx.delete(schema.transfers).run();
    tx.delete(schema.mutationReceipts).run();
    tx.delete(schema.objectMembers).run();
    tx.delete(schema.entryVersions).run();
    tx.delete(schema.entries).run();
    tx.delete(schema.blobs).run();
    tx.delete(schema.maintenanceJobs).run();
    tx.delete(schema.localVaultConnections).run();
    tx.delete(schema.coordinatorState).run();
    // A cold coordinator must still reject tokens issued before the deletion.
    tx.delete(schema.syncAccessRevocations)
      .where(ne(schema.syncAccessRevocations.key, deletionKey))
      .run();
  });
}
