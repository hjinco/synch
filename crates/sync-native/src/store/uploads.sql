CREATE TABLE IF NOT EXISTS upload_parts (
    entry TEXT NOT NULL,
    mutation TEXT NOT NULL,
    part TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(entry, mutation, part)
) WITHOUT ROWID;
