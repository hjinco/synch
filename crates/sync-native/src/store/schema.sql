PRAGMA user_version=1;
CREATE TABLE metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), local_id TEXT NOT NULL, server TEXT NOT NULL, remote_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0);
CREATE TABLE entries (
    id TEXT PRIMARY KEY NOT NULL,
    remote_known INTEGER NOT NULL,
    remote_path TEXT,
    remote_revision INTEGER NOT NULL,
    remote_blob_id TEXT,
    remote_hash TEXT,
    remote_deleted INTEGER NOT NULL,
    remote_updated_at REAL NOT NULL,
    base_path TEXT,
    base_revision INTEGER NOT NULL,
    base_blob_id TEXT,
    base_hash TEXT,
    base_deleted INTEGER NOT NULL,
    local_known INTEGER NOT NULL,
    local_path TEXT,
    local_blob_id TEXT,
    local_hash TEXT,
    local_deleted INTEGER NOT NULL,
    local_updated_at REAL NOT NULL,
    local_mtime REAL,
    local_size REAL,
    dirty INTEGER NOT NULL,
    pending_mutation_id TEXT,
    pending_op TEXT CHECK(pending_op IN ('upsert','delete')),
    pending_status TEXT CHECK(pending_status IN ('pending','blocked')),
    pending_blocked_reason TEXT,
    pending_blocked_encrypted_size_bytes INTEGER,
    pending_blocked_max_file_size_bytes INTEGER,
    pending_base_revision INTEGER,
    pending_base_blob_id TEXT,
    pending_base_hash TEXT,
    pending_blob_id TEXT,
    pending_hash TEXT,
    pending_encrypted_metadata TEXT,
    pending_created_at REAL,
    remote_path_key TEXT,
    local_path_key TEXT,
    extra TEXT,
    -- JSON RevisionInfo for each side. NULL retains the legacy blob reference.
    remote_v3 TEXT,
    base_v3 TEXT,
    local_v3 TEXT,
    pending_v3 TEXT,
    pending_base_v3 TEXT
);
CREATE UNIQUE INDEX local_path ON entries(local_path_key) WHERE local_path_key IS NOT NULL;
CREATE UNIQUE INDEX remote_path ON entries(remote_path_key) WHERE remote_path_key IS NOT NULL;
CREATE INDEX installing ON entries(id)
    WHERE remote_known=1 AND remote_v3 IS NOT NULL AND remote_revision>base_revision;
CREATE INDEX pending_queue ON entries(pending_status, pending_created_at, id) WHERE pending_status IS NOT NULL;
CREATE INDEX mutation_id ON entries(pending_mutation_id) WHERE pending_mutation_id IS NOT NULL;
CREATE TABLE blobs (id TEXT PRIMARY KEY, hash TEXT NOT NULL, bytes BLOB NOT NULL, entry_id TEXT NOT NULL, cached_at REAL NOT NULL);
CREATE TABLE markers (id TEXT PRIMARY KEY, path TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE journal (id TEXT PRIMARY KEY, intent TEXT NOT NULL, source BLOB, target BLOB);
CREATE TABLE upload_parts (
    entry TEXT NOT NULL,
    mutation TEXT NOT NULL,
    part TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(entry, mutation, part)
) WITHOUT ROWID;
