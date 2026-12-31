PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    sync_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
    continued_from_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    CHECK (continued_from_id IS NULL OR continued_from_id != id)
);

CREATE INDEX IF NOT EXISTS idx_notes_recent
    ON notes(deleted_at, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_notes_starred
    ON notes(deleted_at, starred, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_notes_continued_from
    ON notes(continued_from_id);

CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY,
    sync_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    hidden_from_daily INTEGER NOT NULL DEFAULT 0 CHECK (hidden_from_daily IN (0, 1)),
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_topics_active
    ON topics(deleted_at, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS topic_memberships (
    id TEXT PRIMARY KEY,
    sync_id TEXT NOT NULL UNIQUE,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    UNIQUE(topic_id, note_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_memberships_topic
    ON topic_memberships(topic_id, deleted_at, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_topic_memberships_note
    ON topic_memberships(note_id, deleted_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS note_revisions (
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    starred INTEGER NOT NULL CHECK (starred IN (0, 1)),
    continued_from_id TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (note_id, revision)
);

CREATE TABLE IF NOT EXISTS oidc_sessions (
    token_hash BLOB PRIMARY KEY,
    scope TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oidc_logins (
    state_hash BLOB PRIMARY KEY,
    scope TEXT NOT NULL,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    return_to TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS note_sources (
    note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_attachments (
    id TEXT PRIMARY KEY,
    sync_id TEXT NOT NULL UNIQUE,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    content_hash TEXT NOT NULL,
    original_name TEXT NOT NULL,
    alt_text TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size > 0),
    created_at TEXT NOT NULL,
    UNIQUE(note_id, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_note_attachments_note ON note_attachments(note_id, id);
