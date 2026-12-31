package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	store, err := Open(filepath.Join(t.TempDir(), "thoughtglean.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	return store
}

func TestOpenConfiguresSQLite(t *testing.T) {
	store := testStore(t)
	var journalMode string
	if err := store.db.QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		t.Fatal(err)
	}
	if journalMode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}
	var foreignKeys int
	if err := store.db.QueryRow(`PRAGMA foreign_keys`).Scan(&foreignKeys); err != nil {
		t.Fatal(err)
	}
	if foreignKeys != 1 {
		t.Fatalf("foreign_keys = %d, want 1", foreignKeys)
	}
}

func TestRemoteConcurrentEditIsPreservedAsConflictNote(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	initial, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: "sync-conflict-note-001", Title: "初始标题", Content: "第一版",
		Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	updated, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: initial.SyncID, Title: "设备 A", Content: "设备 A 的修改",
		Revision: 2, CreatedAt: initial.CreatedAt, UpdatedAt: "2026-08-11T01:00:00Z",
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	if updated.ID != initial.ID || updated.Revision != 2 {
		t.Fatalf("updated = %#v", updated)
	}
	conflict, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: initial.SyncID, Title: "设备 B", Content: "设备 B 基于旧版本的修改",
		Revision: 2, CreatedAt: initial.CreatedAt, UpdatedAt: "2026-08-11T02:00:00Z",
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	if conflict.ID == initial.ID || conflict.ContinuedFromID == nil || *conflict.ContinuedFromID != initial.ID {
		t.Fatalf("conflict = %#v", conflict)
	}
	backup, err := store.BackupData(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(backup.Notes) != 2 {
		t.Fatalf("notes = %d, want 2", len(backup.Notes))
	}
}

func TestAttachmentDescriptionPersistsAndUpdates(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	note, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: "sync-attach-note-0001", Title: "带图记录", Content: "正文",
		Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	item, err := store.AddAttachment(ctx, Attachment{
		SyncID: "sync-attach-item-0001", NoteID: note.ID, ContentHash: "abc123",
		OriginalName: "shot.png", AltText: "初始说明", MIMEType: "image/png", ByteSize: 42,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateAttachmentAltBySyncID(ctx, item.SyncID, "更新后的说明"); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.GetAttachmentBySyncID(ctx, item.SyncID)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.AltText != "更新后的说明" {
		t.Fatalf("altText = %q", loaded.AltText)
	}
}

func TestTopicsAndTopicPinningSurviveBackup(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	note, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: "sync-topic-note-00001", Title: "游戏攻略", Content: "记录打法",
		Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	archivedAt := "2026-08-12T00:00:00Z"
	topic, err := store.ApplyRemoteTopic(ctx, Topic{
		SyncID: "sync-topic-space-0001", Name: "塞尔达", HiddenFromDaily: true, ArchivedAt: &archivedAt,
		CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	membership, err := store.ApplyRemoteTopicMembership(ctx, TopicMembership{
		SyncID: "sync-topic-member-001", Pinned: true,
		CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	}, topic.SyncID, note.SyncID)
	if err != nil {
		t.Fatal(err)
	}
	if !membership.Pinned || membership.TopicID != topic.ID || membership.NoteID != note.ID {
		t.Fatalf("membership = %#v", membership)
	}

	backup, err := store.FullBackupData(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyBackup(backup); err != nil {
		t.Fatalf("VerifyBackup: %v", err)
	}

	target := testStore(t)
	if err := target.RestoreBackup(ctx, backup); err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	restored, err := target.FullBackupData(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.Topics) != 1 || !restored.Topics[0].HiddenFromDaily || restored.Topics[0].ArchivedAt == nil {
		t.Fatalf("restored topics = %#v", restored.Topics)
	}
	if len(restored.TopicMemberships) != 1 || !restored.TopicMemberships[0].Pinned {
		t.Fatalf("restored memberships = %#v", restored.TopicMemberships)
	}
}

func TestBackupDetectsTampering(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	if _, err := store.ApplyRemoteNote(ctx, Note{
		SyncID: "sync-backup-note-0001", Title: "标题", Content: "原始内容",
		Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z",
	}, ""); err != nil {
		t.Fatal(err)
	}
	backup, err := store.BackupData(ctx)
	if err != nil {
		t.Fatal(err)
	}
	backup.Notes[0].Content = "被篡改"
	if err := VerifyBackup(backup); err == nil {
		t.Fatal("tampered backup passed verification")
	}
}

func TestMigrateCleansUpLegacySchemaAndPreservesNotes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.db")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = raw.Exec(`
		CREATE TABLE notes (
			id TEXT PRIMARY KEY,
			sync_id TEXT NOT NULL UNIQUE,
			request_id TEXT UNIQUE,
			request_hash TEXT,
			title TEXT NOT NULL DEFAULT '',
			content TEXT NOT NULL,
			search_text TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'note',
			starred INTEGER NOT NULL DEFAULT 0,
			continued_from_id TEXT,
			derived_from_id TEXT,
			revision INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			deleted_at TEXT
		);
		CREATE TABLE note_revisions (
			note_id TEXT NOT NULL,
			revision INTEGER NOT NULL,
			title TEXT NOT NULL,
			content TEXT NOT NULL,
			content_hash TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'note',
			starred INTEGER NOT NULL,
			continued_from_id TEXT,
			derived_from_id TEXT,
			deleted_at TEXT,
			created_at TEXT NOT NULL,
			PRIMARY KEY (note_id, revision)
		);
		CREATE TABLE note_sources (
			note_id TEXT PRIMARY KEY,
			url TEXT NOT NULL,
			title TEXT NOT NULL DEFAULT '',
			search_text TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL
		);
		CREATE TABLE note_material_links (id TEXT PRIMARY KEY);
		CREATE TABLE note_verifications (id TEXT PRIMARY KEY);
		INSERT INTO notes (id, sync_id, title, content, search_text, kind, starred, revision, created_at, updated_at)
			VALUES ('note-1', 'sync-legacy-note-0001', '旧笔记', '保留正文', '旧笔记 保留正文', 'procedure', 1, 1, '2026-08-11T00:00:00Z', '2026-08-11T00:00:00Z');
		PRAGMA user_version = 5;
	`)
	raw.Close()
	if err != nil {
		t.Fatal(err)
	}

	migrated, err := Open(path)
	if err != nil {
		t.Fatalf("Open legacy db: %v", err)
	}
	defer migrated.Close()

	note, err := migrated.GetNoteBySyncID(context.Background(), "sync-legacy-note-0001")
	if err != nil {
		t.Fatalf("GetNoteBySyncID after migration: %v", err)
	}
	if note.Title != "旧笔记" || note.Content != "保留正文" || !note.Starred {
		t.Fatalf("migrated note = %#v", note)
	}
	for _, dropped := range []string{"note_material_links", "note_verifications", "note_search"} {
		var count int
		if err := migrated.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = ?`, dropped).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("legacy table %s still exists", dropped)
		}
	}
}
