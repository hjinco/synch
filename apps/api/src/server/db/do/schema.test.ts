import { Buffer } from "node:buffer";
import { afterEach, expect, it } from "vitest";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
} from "../../../../test/helpers/sqlite-coordinator";
import { testId } from "../../../../test/helpers/uuid";
import { blobs, transfers } from "./index";

afterEach(closeAllTestSqliteCoordinators);

const page = {
  blobId: testId("page"),
  kind: "page",
  state: "live",
  ownerEntryId: testId("entry"),
  sizeBytes: 100,
  cipherSha256: Buffer.alloc(32),
  storageGeneration: testId("generation"),
  pageMembers: 1,
  createdAt: 1,
  lastUploadedAt: 1,
} satisfies typeof blobs.$inferInsert;

it("enforces v3 identity, checksum and GC deadlines without changing legacy deadlines", async () => {
  const { handle, sqlite } = await createSqliteCoordinator();
  handle.db.insert(blobs).values(page).run();
  for (const change of [
    "kind = 'unknown'",
    "state = 'unknown'",
    "owner_entry_id = NULL",
    "owner_entry_id = zeroblob(15)",
    "storage_generation = NULL",
    "storage_generation = zeroblob(15)",
    "staged_root_generation = randomblob(16)",
    "cipher_sha256 = NULL",
    "cipher_sha256 = zeroblob(31)",
    "cipher_sha256 = hex(zeroblob(16))",
    "page_members = 0",
    "page_members = NULL",
    "kind = 'block'",
    "state = 'staged'",
    "state = 'pending_delete'",
    "state = 'deleting'",
    "state = 'deleting', delete_after = 'invalid'",
    "io_until = -1",
    "io_until = 'invalid'",
    "size_bytes = 'invalid'",
  ]) {
    expect(() => sqlite.exec(`UPDATE blobs SET ${change}`), change).toThrow(/CHECK/);
  }
  sqlite.exec("UPDATE blobs SET state = 'pending_delete', delete_after = 10");
  expect(() => sqlite.exec("UPDATE blobs SET cipher_sha256 = NULL")).toThrow(
    /check_confirmed_checksum/,
  );
  sqlite.exec("UPDATE blobs SET state = 'live', delete_after = NULL");
  expect(() => sqlite.exec("UPDATE coordinator_state SET usage_epoch = -1")).toThrow(
    /check_usage_epoch/,
  );
  sqlite.exec(`INSERT INTO blobs (blob_id, state, created_at, last_uploaded_at)
		VALUES (randomblob(16), 'pending_delete', 1, 1)`);
});

it("allows abandoned unconfirmed reservations to transition directly to deletion", async () => {
  const { handle, sqlite } = await createSqliteCoordinator();
  handle.db
    .insert(blobs)
    .values({
      ...page,
      state: "staged",
      stagedRootGeneration: testId("root"),
      cipherSha256: null,
    })
    .run();
  expect(() =>
    sqlite.exec("UPDATE blobs SET state = 'live', staged_root_generation = NULL"),
  ).toThrow(/check_confirmed_checksum/);
  sqlite.exec(
    "UPDATE blobs SET state = 'deleting', staged_root_generation = NULL, delete_after = 10",
  );
});

const upload = {
  transferId: testId("transfer"),
  direction: "upload",
  userId: "user",
  localVaultId: testId("local"),
  entryId: page.ownerEntryId,
  rootId: testId("root"),
  mutationId: testId("mutation"),
  baseRevision: 1,
  requestHash: Buffer.alloc(32),
  phase: "open",
  expiresAt: 123,
  memberKind: "page",
  expectedMembers: 2,
} satisfies typeof transfers.$inferInsert;

it("requires complete counters for sealed and committed uploads and releases both writer slots", async () => {
  const { handle, sqlite } = await createSqliteCoordinator();
  handle.db.insert(transfers).values(upload).run();
  for (const change of [
    "expected_members = NULL",
    "expected_members = 0",
    "declared_members = 3",
    "missing_count = -1",
    "mutation_id = NULL",
    "request_hash = NULL",
    "member_kind = NULL",
    "direction = 'other'",
    "phase = 'other'",
  ]) {
    expect(() => sqlite.exec(`UPDATE transfers SET ${change}`), change).toThrow(/CHECK/);
  }
  for (const phase of ["sealed", "committed"]) {
    const advance = sqlite.prepare(
      "UPDATE transfers SET phase = ?, declared_members = ?, missing_count = ?",
    );
    expect(() => advance.run(phase, 1, 0)).toThrow(/check_sealed_upload/);
    expect(() => advance.run(phase, 2, 1)).toThrow(/check_sealed_upload/);
  }
  sqlite.exec("UPDATE transfers SET phase = 'sealed', declared_members = 2");
  const next = { ...upload, transferId: testId("next") };
  expect(() =>
    handle.db
      .insert(transfers)
      .values({ ...next, mutationId: testId("other") })
      .run(),
  ).toThrow(/UNIQUE.*root_id/);
  expect(() =>
    handle.db
      .insert(transfers)
      .values({ ...next, rootId: testId("other") })
      .run(),
  ).toThrow(/UNIQUE.*mutation_id/);
  sqlite.exec("UPDATE transfers SET phase = 'committed'");
  handle.db
    .insert(transfers)
    .values({ ...next, memberKind: null, expectedMembers: 0, phase: "sealed" })
    .run();
});

it("keeps format and batch ceilings out of the database while enforcing edge identity", async () => {
  const { handle, sqlite } = await createSqliteCoordinator();
  handle.db
    .insert(blobs)
    .values({ ...page, pageMembers: 2048 })
    .run();
  handle.db
    .insert(blobs)
    .values({
      ...page,
      kind: "block",
      pageMembers: null,
      blobId: testId("block"),
      storageGeneration: testId("block-gen"),
    })
    .run();
  const edge = sqlite.prepare(`INSERT INTO object_members
		SELECT p.blob_id, b.blob_id, ?, 1 FROM blobs p, blobs b WHERE p.kind = 'page' AND b.kind = 'block'`);
  expect(() => edge.run(-1)).toThrow(/check_declaration_batch/);
  expect(edge.run(7).changes).toBe(1);
  expect(() => edge.run(8)).toThrow(/UNIQUE/);
  expect(() => sqlite.exec("UPDATE object_members SET child_id = parent_id")).toThrow(
    /check_distinct_endpoints/,
  );
  handle.db
    .insert(transfers)
    .values({ ...upload, expectedMembers: 2048 })
    .run();
  sqlite.exec("UPDATE transfers SET member_kind = 'block', expected_members = 512");
  expect(
    sqlite
      .prepare(`SELECT name, wr, strict FROM pragma_table_list
		WHERE name IN ('object_members', 'mutation_receipts', 'transfers') ORDER BY name`)
      .all(),
  ).toEqual([
    { name: "mutation_receipts", wr: 1, strict: 1 },
    { name: "object_members", wr: 1, strict: 1 },
    { name: "transfers", wr: 0, strict: 1 },
  ]);
});

it("seeks shared parents, resume cursors, exact revisions and cleanup deadlines without sorting", async () => {
  const { sqlite } = await createSqliteCoordinator();
  const queries = [
    ["SELECT 1 FROM object_members WHERE child_id = ? LIMIT 1", "idx_members_child"],
    [
      `SELECT child_id FROM object_members WHERE parent_id = ? AND (declaration_batch, child_id) > (?, ?)
			ORDER BY declaration_batch, child_id LIMIT 100`,
      "PRIMARY KEY",
    ],
    [
      `SELECT 1 FROM entry_versions WHERE entry_id = ? AND source_revision = ? AND blob_id = ?
			AND expires_at > ? LIMIT 1`,
      "idx_entry_versions_revision",
    ],
    [
      "SELECT blob_id FROM blobs WHERE io_until <= ? ORDER BY io_until, blob_id LIMIT 100",
      "idx_blobs_pending_io",
    ],
    [
      `SELECT 1 FROM transfers WHERE root_id = ? AND direction = 'read'
			AND phase IN ('open','sealed') AND expires_at > ? LIMIT 1`,
      "idx_read_transfer_root",
    ],
    [
      `SELECT 1 FROM transfers WHERE root_id = ? AND direction = 'upload'
			AND phase IN ('open','sealed') AND expires_at > ? LIMIT 1`,
      "idx_one_writer",
    ],
    [
      `SELECT transfer_id FROM transfers WHERE phase = ? AND expires_at <= ?
			ORDER BY expires_at, transfer_id LIMIT 100`,
      "idx_transfer_ttl",
    ],
  ];
  for (const [query, index] of queries) {
    const plan = sqlite
      .prepare<{ detail: string }, null[]>(`EXPLAIN QUERY PLAN ${query}`)
      .all(...Array(query.split("?").length - 1).fill(null));
    expect(
      plan.map((row) => row.detail),
      query,
    ).toEqual([expect.stringContaining(index)]);
  }
});
