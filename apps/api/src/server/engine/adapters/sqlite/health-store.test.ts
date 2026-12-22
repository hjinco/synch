import { drizzle } from "drizzle-orm/bun-sqlite";
import * as doSchema from "../../../db/do";
import { encodeId } from "../../../db/do/uuid";
import { testId } from "../../../../../test/helpers/uuid";
import { objectFixture } from "../../../../../test/helpers/v3-objects";
import { afterEach, describe, expect, it } from "vitest";

import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import { evaluateHealth, PENDING_DELETE_STALE_MS } from "../../domain/vault-health/health-policy";
import { CoordinatorBlobStore } from "./blob-store";
import { CoordinatorHealthStore } from "./health-store";
import type { CoordinatorStorageHandle } from "./storage-handle";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

describe("sqlite backend: health summary", () => {
  it("retries a failed initialization and rolls back counts with their underlying rows", async () => {
    const { handle, healthStore, unitOfWork } = await createSqliteCoordinator();
    const snapshot = () => healthStore.readHealthSnapshot(1_000, 0);
    handle.exec(`CREATE TRIGGER fail_seed BEFORE UPDATE OF entry_count ON coordinator_state
			BEGIN SELECT RAISE(ABORT, 'failed to seed counts'); END`);
    expect(snapshot).toThrow("failed to seed counts");
    handle.exec("DROP TRIGGER fail_seed");
    handle.exec(
      `INSERT INTO blobs (blob_id, state, size_bytes, created_at, last_uploaded_at)
			VALUES (?, 'live', 10, 10, 10)`,
      encodeId(testId("first")),
    );
    expect(snapshot()).toMatchObject({ entryCount: 0, liveBlobCount: 1 });
    expect(() =>
      unitOfWork.run(() => {
        handle.exec("UPDATE blobs SET state = 'pending_delete'");
        expect(snapshot()?.liveBlobCount).toBe(0);
        throw new Error("cancel commit");
      }),
    ).toThrow("cancel commit");
    expect(snapshot()).toMatchObject({ liveBlobCount: 1, pendingDeleteBlobCount: 0 });
  });

  it("reports entry/blob counts and defers to the injected socket counter", async () => {
    const { handle, commitEntries } = await createSqliteCoordinator();
    const healthStore = new CoordinatorHealthStore(handle, { count: () => 3 });

    await commitEntries(testSession(), {
      mutations: [
        {
          mutationId: testId("m1"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    const snapshot = healthStore.readHealthSnapshot(10_000, 30 * 24 * 60 * 60 * 1000);
    expect(snapshot).toMatchObject({
      vaultId: testId("vault-1"),
      entryCount: 1,
      websocketCount: 3,
    });
  });

  it("counts v3 reservations but only warns about stale legacy uploads", async () => {
    const { handle, healthStore, blobStore } = await createSqliteCoordinator();
    const { start } = objectFixture(handle, { now: () => 0 });
    const now = STAGED_BLOB_STALE_MS;
    start(testId("manifest"), "block", 1);
    const snapshot = healthStore.readHealthSnapshot(now, 0)!;
    expect(snapshot).toMatchObject({ stagedBlobCount: 1, oldestStagedBlobAgeMs: null });
    expect(evaluateHealth(snapshot, now).reasons).not.toContain("staged_blob_stale");

    blobStore.persistStage(testId("legacy"), { now: 1, sizeBytes: 64, deleteAfter: now });
    const mixed = healthStore.readHealthSnapshot(now + 1, 0)!;
    expect(mixed).toMatchObject({ stagedBlobCount: 2, oldestStagedBlobAgeMs: now });
    expect(evaluateHealth(mixed, now + 1).reasons).toContain("staged_blob_stale");
  });

  it("counts version-pinned pending_delete as census only", async () => {
    const { handle, healthStore } = await createSqliteCoordinator();
    const now = 1_000_000;
    insertPendingDeleteBlob(handle, testId("blob-pinned"), now - PENDING_DELETE_STALE_MS);
    insertEntryVersion(handle, {
      blobId: testId("blob-pinned"),
      expiresAt: now + 1,
    });

    const snapshot = healthStore.readHealthSnapshot(now, 30 * 24 * 60 * 60 * 1000);

    expect(snapshot).toMatchObject({
      pendingDeleteBlobCount: 1,
      collectiblePendingDeleteBlobCount: 0,
      oldestPendingDeleteAgeMs: null,
    });
  });

  it("treats unpinned past-due pending_delete as collectible", async () => {
    const { handle, healthStore } = await createSqliteCoordinator();
    const now = 1_000_000;
    const deleteAfter = now - 5_000;
    insertPendingDeleteBlob(handle, testId("blob-collectible"), deleteAfter);

    const snapshot = healthStore.readHealthSnapshot(now, 30 * 24 * 60 * 60 * 1000);

    expect(snapshot).toMatchObject({
      pendingDeleteBlobCount: 1,
      collectiblePendingDeleteBlobCount: 1,
      oldestPendingDeleteAgeMs: now - deleteAfter,
    });
  });

  it("reports collectible pending_delete age without evaluating health", async () => {
    const { handle, healthStore } = await createSqliteCoordinator();
    const now = PENDING_DELETE_STALE_MS + 5_000;
    insertPendingDeleteBlob(handle, testId("blob-stale"), 0);

    const snapshot = healthStore.readHealthSnapshot(now, 30 * 24 * 60 * 60 * 1000);

    expect(snapshot).toMatchObject({
      collectiblePendingDeleteBlobCount: 1,
      oldestPendingDeleteAgeMs: now,
    });
  });

  it("returns null when coordinator_state is absent", async () => {
    const { handle, healthStore } = await createSqliteCoordinator();
    handle.exec("DELETE FROM coordinator_state");

    expect(healthStore.readHealthSnapshot(10_000, 30_000)).toBeNull();
  });

  it("uses covering indexes and a single collectible pending-delete pass in query plans", async () => {
    const { sqlite, handle } = await createSqliteCoordinator();
    const statements: { query: string; params: unknown[] }[] = [];
    const tracedHandle: CoordinatorStorageHandle = {
      db: drizzle(sqlite, {
        schema: doSchema,
        logger: { logQuery: (query, params) => statements.push({ query, params }) },
      }),
      exec: handle.exec.bind(handle),
    };

    const tracedHealth = new CoordinatorHealthStore(tracedHandle, { count: () => 0 });
    tracedHealth.readHealthSnapshot(1_000_000, 30 * 24 * 60 * 60 * 1000);

    expect(statements).toHaveLength(1);
    const healthPlan = statements
      .flatMap(({ query, params }) =>
        handle.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray(),
      )
      .map((row) => row.detail)
      .join("\n");

    expect(healthPlan).not.toMatch(/\bSCAN entries\b/);
    expect(healthPlan).not.toMatch(/\bSCAN local_vault_connections(?! USING COVERING INDEX)\b/);
    expect(healthPlan).toContain("COVERING INDEX idx_blobs_state_kind_uploaded");
    expect(healthPlan).toContain("COVERING INDEX idx_local_vault_connections_last_connected_at");
    expect(healthPlan).toContain("MATERIALIZE");
    expect(healthPlan).toContain("COVERING INDEX idx_blobs_state_delete_after_cov");
    expect(healthPlan.match(/\bobject_members\b/g)).toHaveLength(1);

    statements.length = 0;
    const tracedBlobs = new CoordinatorBlobStore(tracedHandle);
    tracedBlobs.listStaleStagedBlobs(1_000_000, 50);

    expect(statements).toHaveLength(1);
    const stalePlan = statements
      .flatMap(({ query, params }) =>
        handle.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray(),
      )
      .map((row) => row.detail)
      .join("\n");

    expect(stalePlan).toContain("idx_blobs_state_kind_uploaded");
    expect(stalePlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });
});

function insertPendingDeleteBlob(
  handle: CoordinatorStorageHandle,
  blobId: string,
  deleteAfter: number,
): void {
  handle.exec(
    `
		INSERT INTO blobs (
			blob_id, state, size_bytes, created_at, last_uploaded_at, delete_after
		) VALUES (?, 'pending_delete', 100, ?, ?, ?)
		`,
    encodeId(blobId),
    deleteAfter,
    deleteAfter,
    deleteAfter,
  );
}

function insertEntryVersion(
  handle: CoordinatorStorageHandle,
  input: { blobId: string; expiresAt: number },
): void {
  handle.exec(
    `
		INSERT INTO entry_versions (
			version_id, entry_id, source_revision, op_type, blob_id,
			encrypted_metadata, reason, bucket_start_ms, captured_at, expires_at,
			created_by_user_id, created_by_local_vault_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
    encodeId(testId("version-1")),
    encodeId(testId("entry-1")),
    1,
    "upsert",
    encodeId(input.blobId),
    "metadata",
    "before_delete",
    null,
    1,
    input.expiresAt,
    "user-1",
    encodeId(testId("local-1")),
  );
}
