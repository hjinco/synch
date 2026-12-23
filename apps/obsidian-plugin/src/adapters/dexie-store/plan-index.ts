import Dexie from "dexie/dist/dexie.mjs";
import type { PlanObject, PlanScratch } from "@synch/sync-runtime/store";
import type { SyncDexieDatabase } from "./database";

// Keys are random per scan. An interrupted scan has no authority to resume
// from this scratch data. Its durable upload journal lives separately.
export type ScratchRow = PlanObject & { plan: string; expiresAt?: number; records?: Uint8Array };
const grace = 24 * 60 * 60 * 1000;

export async function openPlanScratch(db: SyncDexieDatabase): Promise<PlanScratch> {
  const table = db.planObjects;
  const plan = crypto.randomUUID();
  const range = (id: string) =>
    table.where("[plan+id]").between([id, ""], [id, "\uffff"], true, true);
  const pages = (id: string) => id + ":pages";
  const discard = async (id: string) => {
    await range(pages(id)).delete();
    await range(id).delete();
  };
  const marker = { plan, id: "", expiresAt: Date.now() + grace };

  // Remove abandoned scratch rows on the next scan. A stale handle cannot
  // silently continue with an empty index if another opener reclaimed it.
  await db.transaction("rw", table, async () => {
    const expired = table.where("expiresAt").belowOrEqual(Date.now());
    for (let old = await expired.first(); old; old = await expired.first()) {
      await discard(old.plan);
    }
    await table.add(marker);
  });

  // Fully reused scans can go a long time without a reserve. Refresh on
  // either read or write, retaining read-only transactions between renewals.
  const access = async <R>(mode: "r" | "rw", run: () => Promise<R>): Promise<R> => {
    const now = Date.now();
    const renew = marker.expiresAt - now <= grace / 2;
    const expiresAt = now + grace;
    const result = await db.transaction(renew ? "rw" : mode, table, async () => {
      if (!(await table.get([plan, ""]))) throw new Error("Expired plan index");
      const value = await run();
      if (renew) await table.put({ ...marker, expiresAt });
      return value;
    });
    if (renew) marker.expiresAt = expiresAt;
    return result;
  };
  const reserve = async (objects: PlanObject[]) => {
    const unique = new Map<string, ScratchRow>();
    const check = (old: ScratchRow | undefined, row: PlanObject) => {
      if (old && (!old.verified || !row.verified || old.fingerprint !== row.fingerprint)) {
        throw new Error("Conflicting v3 object ID");
      }
    };
    for (const row of objects) {
      if (!row.id) throw new Error("Missing v3 object ID");
      check(unique.get(row.id), row);
      unique.set(row.id, {
        plan,
        id: row.id,
        fingerprint: row.fingerprint,
        verified: row.verified,
      });
    }
    const rows = [...unique.values()];
    await access("rw", async () => {
      const previous = await table.bulkGet(rows.map((row) => [plan, row.id]));
      rows.forEach((row, i) => check(previous[i], row));
      try {
        await table.bulkAdd(rows.filter((_, i) => !previous[i]));
      } catch (error) {
        // Only capacity failures allow a fresh plan without reuse.
        if (
          error instanceof Dexie.BulkError &&
          error.failures.length > 0 &&
          error.failures.every((failure) => failure.name === "QuotaExceededError")
        ) {
          throw error.failures[0];
        }
        throw error;
      }
    });
  };
  return {
    isEmpty: () =>
      access("r", async () => {
        return (await range(plan).limit(2).count()) === 1;
      }),
    find: (fingerprint) =>
      access("r", async () => {
        const row = await table.where("[plan+fingerprint]").equals([plan, fingerprint]).first();
        return row ? { id: row.id, verified: row.verified, fingerprint: row.fingerprint } : null;
      }),
    reserve,
    rememberPage: (id, records) =>
      access("rw", async () => {
        await table.add({ plan: pages(plan), id, records });
      }),
    loadPage: (id) =>
      access("r", async () => {
        const row = await table.get([pages(plan), id]);
        if (!row?.records) throw new Error("Missing base page");
        return row.records;
      }),
    close: () => db.transaction("rw", table, () => discard(plan)),
  };
}
