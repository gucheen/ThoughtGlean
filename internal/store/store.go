package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

var ErrNotFound = errors.New("note not found")

type ValidationError struct {
	Message string
}

func (e *ValidationError) Error() string { return e.Message }

func invalidInput(message string) error { return &ValidationError{Message: message} }

type Note struct {
	ID              string  `json:"id"`
	SyncID          string  `json:"syncId"`
	Title           string  `json:"title"`
	Content         string  `json:"content"`
	Starred         bool    `json:"starred"`
	ContinuedFromID *string `json:"continuedFromId,omitempty"`
	Revision        int     `json:"revision"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
	DeletedAt       *string `json:"deletedAt,omitempty"`
}

type NoteSource struct {
	NoteID    string `json:"noteId"`
	URL       string `json:"url"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
}

type Topic struct {
	HiddenFromDaily bool    `json:"hiddenFromDaily,omitempty"`
	ArchivedAt      *string `json:"archivedAt,omitempty"`
	ID              string  `json:"id"`
	SyncID          string  `json:"syncId"`
	Name            string  `json:"name"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
	DeletedAt       *string `json:"deletedAt,omitempty"`
}

type TopicMembership struct {
	ID        string  `json:"id"`
	SyncID    string  `json:"syncId"`
	TopicID   string  `json:"topicId"`
	NoteID    string  `json:"noteId"`
	Pinned    bool    `json:"pinned"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
	DeletedAt *string `json:"deletedAt,omitempty"`
}

type Attachment struct {
	ID           string `json:"id"`
	SyncID       string `json:"syncId"`
	NoteID       string `json:"noteId"`
	ContentHash  string `json:"contentHash"`
	OriginalName string `json:"originalName"`
	AltText      string `json:"altText,omitempty"`
	MIMEType     string `json:"mimeType"`
	ByteSize     int64  `json:"byteSize"`
	CreatedAt    string `json:"createdAt"`
}

// Backup is a complete, portable snapshot of the authoritative note data.
type Backup struct {
	Format           string            `json:"format"`
	Version          int               `json:"version"`
	GeneratedAt      string            `json:"generatedAt"`
	Notes            []Note            `json:"notes"`
	Revisions        []NoteRevision    `json:"revisions"`
	Sources          []NoteSource      `json:"sources,omitempty"`
	Topics           []Topic           `json:"topics,omitempty"`
	TopicMemberships []TopicMembership `json:"topicMemberships,omitempty"`
	Attachments      []Attachment      `json:"attachments,omitempty"`
	Integrity        BackupIntegrity   `json:"integrity"`
}

type NoteRevision struct {
	NoteID          string  `json:"noteId"`
	Revision        int     `json:"revision"`
	Title           string  `json:"title"`
	Content         string  `json:"content"`
	ContentHash     string  `json:"contentHash"`
	Starred         bool    `json:"starred"`
	ContinuedFromID *string `json:"continuedFromId,omitempty"`
	DeletedAt       *string `json:"deletedAt,omitempty"`
	CreatedAt       string  `json:"createdAt"`
}

type BackupIntegrity struct {
	Algorithm string `json:"algorithm"`
	SHA256    string `json:"sha256"`
}

type Store struct {
	db *sql.DB
}

func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create data directory: %w", err)
	}
	parameters := url.Values{}
	parameters.Add("_pragma", "busy_timeout(5000)")
	parameters.Add("_pragma", "foreign_keys(ON)")
	parameters.Add("_pragma", "journal_mode(WAL)")
	parameters.Add("_pragma", "synchronous(FULL)")
	dsn := path + "?" + parameters.Encode()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("ping database: %w", err)
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize database: %w", err)
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate database: %w", err)
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) GetNote(ctx context.Context, id string) (Note, error) {
	return getNote(ctx, s.db, id)
}

func (s *Store) GetNoteBySyncID(ctx context.Context, syncID string) (Note, error) {
	row := s.db.QueryRowContext(ctx, `SELECT id, sync_id, title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at FROM notes WHERE sync_id = ?`, syncID)
	note, err := scanNote(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Note{}, ErrNotFound
	}
	return note, err
}

func (s *Store) ApplyRemoteTopic(ctx context.Context, incoming Topic) (Topic, error) {
	incoming.Name = strings.TrimSpace(incoming.Name)
	if !validSyncID(incoming.SyncID) || incoming.Name == "" || len(incoming.Name) > 80 {
		return Topic{}, invalidInput("invalid topic")
	}
	if _, err := time.Parse(time.RFC3339Nano, incoming.CreatedAt); err != nil {
		return Topic{}, invalidInput("invalid topic creation time")
	}
	incomingUpdated, err := time.Parse(time.RFC3339Nano, incoming.UpdatedAt)
	if err != nil {
		return Topic{}, invalidInput("invalid topic update time")
	}
	if incoming.DeletedAt != nil {
		if _, err := time.Parse(time.RFC3339Nano, *incoming.DeletedAt); err != nil {
			return Topic{}, invalidInput("invalid topic deletion time")
		}
	}
	if incoming.ArchivedAt != nil {
		if _, err := time.Parse(time.RFC3339Nano, *incoming.ArchivedAt); err != nil {
			return Topic{}, invalidInput("invalid space archive time")
		}
	}
	var existing Topic
	err = s.db.QueryRowContext(ctx, `SELECT id, sync_id, name, created_at, updated_at, deleted_at, hidden_from_daily, archived_at FROM topics WHERE sync_id = ?`, incoming.SyncID).
		Scan(&existing.ID, &existing.SyncID, &existing.Name, &existing.CreatedAt, &existing.UpdatedAt, &existing.DeletedAt, &existing.HiddenFromDaily, &existing.ArchivedAt)
	if err == nil {
		existingUpdated, parseErr := time.Parse(time.RFC3339Nano, existing.UpdatedAt)
		if parseErr == nil && incomingUpdated.Before(existingUpdated) {
			return existing, nil
		}
		_, err = s.db.ExecContext(ctx, `UPDATE topics SET name = ?, updated_at = ?, deleted_at = ?, hidden_from_daily = ?, archived_at = ? WHERE id = ?`,
			incoming.Name, incoming.UpdatedAt, incoming.DeletedAt, incoming.HiddenFromDaily, incoming.ArchivedAt, existing.ID)
		incoming.ID = existing.ID
		return incoming, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Topic{}, err
	}
	incoming.ID, err = newSyncID()
	if err != nil {
		return Topic{}, err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO topics (id, sync_id, name, created_at, updated_at, deleted_at, hidden_from_daily, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		incoming.ID, incoming.SyncID, incoming.Name, incoming.CreatedAt, incoming.UpdatedAt, incoming.DeletedAt, incoming.HiddenFromDaily, incoming.ArchivedAt)
	return incoming, err
}

func (s *Store) ApplyRemoteTopicMembership(ctx context.Context, incoming TopicMembership, topicSyncID, noteSyncID string) (TopicMembership, error) {
	if !validSyncID(incoming.SyncID) || !validSyncID(topicSyncID) || !validSyncID(noteSyncID) {
		return TopicMembership{}, invalidInput("invalid topic membership")
	}
	if _, err := time.Parse(time.RFC3339Nano, incoming.CreatedAt); err != nil {
		return TopicMembership{}, invalidInput("invalid topic membership creation time")
	}
	incomingUpdated, err := time.Parse(time.RFC3339Nano, incoming.UpdatedAt)
	if err != nil {
		return TopicMembership{}, invalidInput("invalid topic membership update time")
	}
	if incoming.DeletedAt != nil {
		if _, err := time.Parse(time.RFC3339Nano, *incoming.DeletedAt); err != nil {
			return TopicMembership{}, invalidInput("invalid topic membership deletion time")
		}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return TopicMembership{}, err
	}
	defer tx.Rollback()
	var topicID, noteID string
	var topicDeletedAt, noteDeletedAt *string
	if err := tx.QueryRowContext(ctx, `SELECT id, deleted_at FROM topics WHERE sync_id = ?`, topicSyncID).Scan(&topicID, &topicDeletedAt); err != nil {
		return TopicMembership{}, invalidInput("topic does not exist")
	}
	if err := tx.QueryRowContext(ctx, `SELECT id, deleted_at FROM notes WHERE sync_id = ?`, noteSyncID).Scan(&noteID, &noteDeletedAt); err != nil {
		return TopicMembership{}, invalidInput("topic record does not exist")
	}
	if incoming.DeletedAt == nil && (topicDeletedAt != nil || noteDeletedAt != nil) {
		return TopicMembership{}, invalidInput("topic or record is deleted")
	}
	var existing TopicMembership
	err = tx.QueryRowContext(ctx, `SELECT id, sync_id, topic_id, note_id, pinned, created_at, updated_at, deleted_at FROM topic_memberships WHERE sync_id = ? OR (topic_id = ? AND note_id = ?) ORDER BY CASE WHEN sync_id = ? THEN 0 ELSE 1 END LIMIT 1`,
		incoming.SyncID, topicID, noteID, incoming.SyncID).
		Scan(&existing.ID, &existing.SyncID, &existing.TopicID, &existing.NoteID, &existing.Pinned, &existing.CreatedAt, &existing.UpdatedAt, &existing.DeletedAt)
	if err == nil {
		if existing.TopicID != topicID || existing.NoteID != noteID {
			return TopicMembership{}, invalidInput("topic membership sync id is already in use")
		}
		existingUpdated, parseErr := time.Parse(time.RFC3339Nano, existing.UpdatedAt)
		if parseErr == nil && incomingUpdated.Before(existingUpdated) {
			return existing, tx.Commit()
		}
		if _, err := tx.ExecContext(ctx, `UPDATE topic_memberships SET pinned = ?, updated_at = ?, deleted_at = ? WHERE id = ?`,
			incoming.Pinned, incoming.UpdatedAt, incoming.DeletedAt, existing.ID); err != nil {
			return TopicMembership{}, err
		}
		incoming.ID, incoming.SyncID, incoming.TopicID, incoming.NoteID = existing.ID, existing.SyncID, topicID, noteID
		return incoming, tx.Commit()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return TopicMembership{}, err
	}
	incoming.ID, err = newSyncID()
	if err != nil {
		return TopicMembership{}, err
	}
	incoming.TopicID, incoming.NoteID = topicID, noteID
	if _, err := tx.ExecContext(ctx, `INSERT INTO topic_memberships (id, sync_id, topic_id, note_id, pinned, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		incoming.ID, incoming.SyncID, topicID, noteID, incoming.Pinned, incoming.CreatedAt, incoming.UpdatedAt, incoming.DeletedAt); err != nil {
		return TopicMembership{}, err
	}
	return incoming, tx.Commit()
}

func (s *Store) SetNoteSource(ctx context.Context, noteID string, source NoteSource) (NoteSource, error) {
	if _, err := s.GetNote(ctx, noteID); err != nil {
		return NoteSource{}, err
	}
	if strings.TrimSpace(source.URL) == "" {
		if _, err := s.db.ExecContext(ctx, `DELETE FROM note_sources WHERE note_id = ?`, noteID); err != nil {
			return NoteSource{}, err
		}
		return NoteSource{}, nil
	}
	parsed, err := url.ParseRequestURI(source.URL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return NoteSource{}, invalidInput("source URL must be an absolute HTTP(S) URL")
	}
	if len(source.URL) > 4096 || len(source.Title) > 500 {
		return NoteSource{}, invalidInput("source URL or title is too long")
	}
	source.NoteID = noteID
	source.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	_, err = s.db.ExecContext(ctx, `INSERT INTO note_sources (note_id, url, title, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(note_id) DO UPDATE SET url = excluded.url, title = excluded.title, updated_at = excluded.updated_at`,
		source.NoteID, source.URL, source.Title, source.UpdatedAt)
	if err != nil {
		return NoteSource{}, err
	}
	return source, nil
}

func (s *Store) AddAttachment(ctx context.Context, attachment Attachment) (Attachment, error) {
	if _, err := s.GetNote(ctx, attachment.NoteID); err != nil {
		return Attachment{}, err
	}
	attachment.OriginalName = strings.TrimSpace(attachment.OriginalName)
	if attachment.OriginalName == "" || len(attachment.OriginalName) > 255 || attachment.ByteSize <= 0 {
		return Attachment{}, invalidInput("invalid attachment metadata")
	}
	attachment.CreatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if attachment.SyncID == "" {
		syncID, err := newSyncID()
		if err != nil {
			return Attachment{}, err
		}
		attachment.SyncID = syncID
	} else if !validSyncID(attachment.SyncID) {
		return Attachment{}, invalidInput("invalid attachment sync id")
	}
	var err error
	attachment.ID, err = newSyncID()
	if err != nil {
		return Attachment{}, err
	}
	attachment.AltText = strings.TrimSpace(attachment.AltText)
	if len(attachment.AltText) > 500 {
		return Attachment{}, invalidInput("image description is too long")
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO note_attachments (id, sync_id, note_id, content_hash, original_name, alt_text, mime_type, byte_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		attachment.ID, attachment.SyncID, attachment.NoteID, attachment.ContentHash, attachment.OriginalName, attachment.AltText, attachment.MIMEType, attachment.ByteSize, attachment.CreatedAt)
	if err != nil {
		return Attachment{}, err
	}
	return attachment, nil
}

func (s *Store) ListAllAttachments(ctx context.Context) ([]Attachment, error) {
	return allAttachments(ctx, s.db)
}

func allAttachments(ctx context.Context, q queryer) ([]Attachment, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, sync_id, note_id, content_hash, original_name, alt_text, mime_type, byte_size, created_at FROM note_attachments ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	attachments := make([]Attachment, 0)
	for rows.Next() {
		var attachment Attachment
		if err := rows.Scan(&attachment.ID, &attachment.SyncID, &attachment.NoteID, &attachment.ContentHash, &attachment.OriginalName, &attachment.AltText, &attachment.MIMEType, &attachment.ByteSize, &attachment.CreatedAt); err != nil {
			return nil, err
		}
		attachments = append(attachments, attachment)
	}
	return attachments, rows.Err()
}

func (s *Store) GetAttachment(ctx context.Context, id string) (Attachment, error) {
	var attachment Attachment
	err := s.db.QueryRowContext(ctx, `SELECT id, sync_id, note_id, content_hash, original_name, alt_text, mime_type, byte_size, created_at FROM note_attachments WHERE id = ?`, id).
		Scan(&attachment.ID, &attachment.SyncID, &attachment.NoteID, &attachment.ContentHash, &attachment.OriginalName, &attachment.AltText, &attachment.MIMEType, &attachment.ByteSize, &attachment.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Attachment{}, ErrNotFound
	}
	return attachment, err
}

func (s *Store) GetAttachmentBySyncID(ctx context.Context, syncID string) (Attachment, error) {
	var attachment Attachment
	err := s.db.QueryRowContext(ctx, `SELECT id, sync_id, note_id, content_hash, original_name, alt_text, mime_type, byte_size, created_at FROM note_attachments WHERE sync_id = ?`, syncID).
		Scan(&attachment.ID, &attachment.SyncID, &attachment.NoteID, &attachment.ContentHash, &attachment.OriginalName, &attachment.AltText, &attachment.MIMEType, &attachment.ByteSize, &attachment.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Attachment{}, ErrNotFound
	}
	return attachment, err
}

func (s *Store) UpdateAttachmentAltBySyncID(ctx context.Context, syncID, altText string) error {
	altText = strings.TrimSpace(altText)
	if !validSyncID(syncID) || len(altText) > 500 {
		return invalidInput("invalid image description")
	}
	result, err := s.db.ExecContext(ctx, `UPDATE note_attachments SET alt_text = ? WHERE sync_id = ?`, altText, syncID)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if changed == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) DeleteAttachmentBySyncID(ctx context.Context, syncID string) error {
	result, err := s.db.ExecContext(ctx, `DELETE FROM note_attachments WHERE sync_id = ?`, syncID)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if changed == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) AttachmentReferenceCount(ctx context.Context, contentHash string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM note_attachments WHERE content_hash = ?`, contentHash).Scan(&count)
	return count, err
}

// BackupData returns every note, including trashed records, and every saved
// revision. Its integrity digest covers all fields except the digest itself.
func (s *Store) BackupData(ctx context.Context) (Backup, error) {
	return s.backupData(ctx, false)
}

// FullBackupData returns a transactionally consistent snapshot including
// attachment metadata. Callers must archive the referenced content files.
func (s *Store) FullBackupData(ctx context.Context) (Backup, error) {
	return s.backupData(ctx, true)
}

func (s *Store) backupData(ctx context.Context, includeAttachments bool) (Backup, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Backup{}, err
	}
	defer tx.Rollback()
	notes, err := allNotes(ctx, tx)
	if err != nil {
		return Backup{}, err
	}
	revisions, err := allRevisions(ctx, tx)
	if err != nil {
		return Backup{}, err
	}
	backup := Backup{
		Format:      "thoughtglean-backup",
		Version:     3,
		GeneratedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Notes:       notes,
		Revisions:   revisions,
	}
	backup.Sources, err = allSources(ctx, tx)
	if err != nil {
		return Backup{}, err
	}
	backup.Topics, err = allTopics(ctx, tx)
	if err != nil {
		return Backup{}, err
	}
	backup.TopicMemberships, err = allTopicMemberships(ctx, tx)
	if err != nil {
		return Backup{}, err
	}
	if includeAttachments {
		backup.Attachments, err = allAttachments(ctx, tx)
		if err != nil {
			return Backup{}, err
		}
	}
	if err := sealBackup(&backup); err != nil {
		return Backup{}, err
	}
	if err := tx.Commit(); err != nil {
		return Backup{}, err
	}
	return backup, nil
}

// VerifyBackup verifies both the format contract and the snapshot digest.
func VerifyBackup(backup Backup) error {
	if backup.Format != "thoughtglean-backup" || (backup.Version != 2 && backup.Version != 3) {
		return errors.New("unsupported backup format")
	}
	if backup.Integrity.Algorithm != "sha256" || len(backup.Integrity.SHA256) != sha256.Size*2 {
		return errors.New("backup is missing a SHA-256 integrity value")
	}
	expected := backup.Integrity.SHA256
	if err := sealBackup(&backup); err != nil {
		return err
	}
	if backup.Integrity.SHA256 != expected {
		return errors.New("backup integrity check failed")
	}
	for _, revision := range backup.Revisions {
		hash := sha256.Sum256([]byte(revision.Content))
		if revision.ContentHash != hex.EncodeToString(hash[:]) {
			return fmt.Errorf("content hash mismatch for note %s revision %d", revision.NoteID, revision.Revision)
		}
	}
	return validateBackupStructure(backup)
}

func sealBackup(backup *Backup) error {
	backup.Integrity = BackupIntegrity{}
	payload, err := json.Marshal(backup)
	if err != nil {
		return err
	}
	hash := sha256.Sum256(payload)
	backup.Integrity = BackupIntegrity{Algorithm: "sha256", SHA256: hex.EncodeToString(hash[:])}
	return nil
}

func SealBackup(backup *Backup) error { return sealBackup(backup) }

func validateBackupStructure(backup Backup) error {
	if _, err := time.Parse(time.RFC3339Nano, backup.GeneratedAt); err != nil {
		return errors.New("backup has an invalid generation time")
	}
	notes := make(map[string]Note, len(backup.Notes))
	for _, note := range backup.Notes {
		if note.ID == "" || note.Revision <= 0 || strings.TrimSpace(note.Content) == "" {
			return fmt.Errorf("backup has an invalid note %s", note.ID)
		}
		if _, exists := notes[note.ID]; exists {
			return fmt.Errorf("backup has duplicate note id %s", note.ID)
		}
		notes[note.ID] = note
	}
	revisions := make(map[string]map[int]NoteRevision, len(notes))
	for _, revision := range backup.Revisions {
		if _, exists := notes[revision.NoteID]; !exists || revision.Revision <= 0 {
			return fmt.Errorf("backup has an invalid revision for note %s", revision.NoteID)
		}
		byNumber := revisions[revision.NoteID]
		if byNumber == nil {
			byNumber = make(map[int]NoteRevision)
			revisions[revision.NoteID] = byNumber
		}
		if _, exists := byNumber[revision.Revision]; exists {
			return fmt.Errorf("backup has duplicate revision %d for note %s", revision.Revision, revision.NoteID)
		}
		byNumber[revision.Revision] = revision
	}
	for id, note := range notes {
		if note.ContinuedFromID != nil {
			if *note.ContinuedFromID == id {
				return fmt.Errorf("note %s cannot continue itself", id)
			}
			if _, exists := notes[*note.ContinuedFromID]; !exists {
				return fmt.Errorf("note %s references a missing continued note", id)
			}
		}
		byNumber := revisions[id]
		if len(byNumber) != note.Revision {
			return fmt.Errorf("note %s has incomplete revision history", id)
		}
		for number := 1; number <= note.Revision; number++ {
			if _, exists := byNumber[number]; !exists {
				return fmt.Errorf("note %s is missing revision %d", id, number)
			}
		}
		latest := byNumber[note.Revision]
		if latest.Title != note.Title || latest.Content != note.Content || latest.Starred != note.Starred ||
			!sameStringPointer(latest.ContinuedFromID, note.ContinuedFromID) || !sameStringPointer(latest.DeletedAt, note.DeletedAt) || latest.CreatedAt != note.UpdatedAt {
			return fmt.Errorf("note %s does not match its latest revision", id)
		}
	}
	topics := make(map[string]Topic, len(backup.Topics))
	topicSyncIDs := make(map[string]struct{}, len(backup.Topics))
	for _, topic := range backup.Topics {
		if topic.ID == "" || topic.SyncID == "" || strings.TrimSpace(topic.Name) == "" || len(topic.Name) > 80 {
			return fmt.Errorf("backup has an invalid topic %s", topic.ID)
		}
		if _, err := time.Parse(time.RFC3339Nano, topic.CreatedAt); err != nil {
			return fmt.Errorf("backup has an invalid topic creation time %s", topic.ID)
		}
		if _, err := time.Parse(time.RFC3339Nano, topic.UpdatedAt); err != nil {
			return fmt.Errorf("backup has an invalid topic update time %s", topic.ID)
		}
		if topic.DeletedAt != nil {
			if _, err := time.Parse(time.RFC3339Nano, *topic.DeletedAt); err != nil {
				return fmt.Errorf("backup has an invalid topic deletion time %s", topic.ID)
			}
		}
		if topic.ArchivedAt != nil {
			if _, err := time.Parse(time.RFC3339Nano, *topic.ArchivedAt); err != nil {
				return fmt.Errorf("backup has an invalid space archive time %s", topic.ID)
			}
		}
		if _, exists := topics[topic.ID]; exists {
			return fmt.Errorf("backup has duplicate topic id %s", topic.ID)
		}
		if _, exists := topicSyncIDs[topic.SyncID]; exists {
			return fmt.Errorf("backup has duplicate topic sync id %s", topic.SyncID)
		}
		topics[topic.ID], topicSyncIDs[topic.SyncID] = topic, struct{}{}
	}
	membershipSyncIDs := make(map[string]struct{}, len(backup.TopicMemberships))
	membershipPairs := make(map[string]struct{}, len(backup.TopicMemberships))
	for _, membership := range backup.TopicMemberships {
		_, noteExists := notes[membership.NoteID]
		_, topicExists := topics[membership.TopicID]
		pair := membership.TopicID + "\x00" + membership.NoteID
		if membership.ID == "" || membership.SyncID == "" || !topicExists || !noteExists {
			return fmt.Errorf("backup has an invalid topic membership %s", membership.ID)
		}
		if _, err := time.Parse(time.RFC3339Nano, membership.CreatedAt); err != nil {
			return fmt.Errorf("backup has an invalid topic membership creation time %s", membership.ID)
		}
		if _, err := time.Parse(time.RFC3339Nano, membership.UpdatedAt); err != nil {
			return fmt.Errorf("backup has an invalid topic membership update time %s", membership.ID)
		}
		if membership.DeletedAt != nil {
			if _, err := time.Parse(time.RFC3339Nano, *membership.DeletedAt); err != nil {
				return fmt.Errorf("backup has an invalid topic membership deletion time %s", membership.ID)
			}
		}
		if _, exists := membershipSyncIDs[membership.SyncID]; exists {
			return fmt.Errorf("backup has duplicate topic membership sync id %s", membership.SyncID)
		}
		if _, exists := membershipPairs[pair]; exists {
			return fmt.Errorf("backup has duplicate topic membership for topic %s", membership.TopicID)
		}
		membershipSyncIDs[membership.SyncID], membershipPairs[pair] = struct{}{}, struct{}{}
	}
	return nil
}

func sameStringPointer(left, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

// RestoreBackup replaces all current data with a verified backup atomically.
func (s *Store) RestoreBackup(ctx context.Context, backup Backup) error {
	if err := VerifyBackup(backup); err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM notes`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM topics`); err != nil {
		return err
	}
	for _, note := range backup.Notes {
		if note.SyncID == "" {
			note.SyncID, err = newSyncID()
			if err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO notes (id, sync_id, title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at)
			VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
			note.ID, note.SyncID, note.Title, note.Content, note.Starred, note.Revision, note.CreatedAt, note.UpdatedAt, note.DeletedAt); err != nil {
			return err
		}
	}
	for _, note := range backup.Notes {
		if note.ContinuedFromID == nil {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE notes SET continued_from_id = ? WHERE id = ?`, *note.ContinuedFromID, note.ID); err != nil {
			return err
		}
	}
	for _, revision := range backup.Revisions {
		if _, err := tx.ExecContext(ctx, `INSERT INTO note_revisions (note_id, revision, title, content, content_hash, starred, continued_from_id, deleted_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			revision.NoteID, revision.Revision, revision.Title, revision.Content, revision.ContentHash,
			revision.Starred, revision.ContinuedFromID, revision.DeletedAt, revision.CreatedAt); err != nil {
			return err
		}
	}
	for _, attachment := range backup.Attachments {
		if attachment.ID == "" {
			attachment.ID, err = newSyncID()
			if err != nil {
				return err
			}
		}
		if attachment.SyncID == "" {
			attachment.SyncID, err = newSyncID()
			if err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO note_attachments (id, sync_id, note_id, content_hash, original_name, alt_text, mime_type, byte_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			attachment.ID, attachment.SyncID, attachment.NoteID, attachment.ContentHash, attachment.OriginalName, attachment.AltText, attachment.MIMEType, attachment.ByteSize, attachment.CreatedAt); err != nil {
			return err
		}
	}
	for _, source := range backup.Sources {
		if _, err := tx.ExecContext(ctx, `INSERT INTO note_sources (note_id, url, title, updated_at) VALUES (?, ?, ?, ?)`,
			source.NoteID, source.URL, source.Title, source.UpdatedAt); err != nil {
			return err
		}
	}
	for _, topic := range backup.Topics {
		if _, err := tx.ExecContext(ctx, `INSERT INTO topics (id, sync_id, name, created_at, updated_at, deleted_at, hidden_from_daily, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			topic.ID, topic.SyncID, topic.Name, topic.CreatedAt, topic.UpdatedAt, topic.DeletedAt, topic.HiddenFromDaily, topic.ArchivedAt); err != nil {
			return err
		}
	}
	for _, membership := range backup.TopicMemberships {
		if _, err := tx.ExecContext(ctx, `INSERT INTO topic_memberships (id, sync_id, topic_id, note_id, pinned, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			membership.ID, membership.SyncID, membership.TopicID, membership.NoteID, membership.Pinned, membership.CreatedAt, membership.UpdatedAt, membership.DeletedAt); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func allNotes(ctx context.Context, q queryer) ([]Note, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, sync_id, title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at
		FROM notes ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	notes := make([]Note, 0)
	for rows.Next() {
		note, err := scanNote(rows)
		if err != nil {
			return nil, err
		}
		notes = append(notes, note)
	}
	return notes, rows.Err()
}

func allRevisions(ctx context.Context, q queryer) ([]NoteRevision, error) {
	rows, err := q.QueryContext(ctx, `SELECT note_id, revision, title, content, content_hash, starred, continued_from_id, deleted_at, created_at
		FROM note_revisions ORDER BY note_id ASC, revision ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	revisions := make([]NoteRevision, 0)
	for rows.Next() {
		var revision NoteRevision
		var starred int
		var continued sql.NullString
		var deleted sql.NullString
		if err := rows.Scan(&revision.NoteID, &revision.Revision, &revision.Title, &revision.Content, &revision.ContentHash,
			&starred, &continued, &deleted, &revision.CreatedAt); err != nil {
			return nil, err
		}
		revision.Starred = starred != 0
		if continued.Valid {
			revision.ContinuedFromID = &continued.String
		}
		if deleted.Valid {
			revision.DeletedAt = &deleted.String
		}
		revisions = append(revisions, revision)
	}
	return revisions, rows.Err()
}

func allSources(ctx context.Context, q queryer) ([]NoteSource, error) {
	rows, err := q.QueryContext(ctx, `SELECT note_id, url, title, updated_at FROM note_sources ORDER BY note_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sources := make([]NoteSource, 0)
	for rows.Next() {
		var source NoteSource
		if err := rows.Scan(&source.NoteID, &source.URL, &source.Title, &source.UpdatedAt); err != nil {
			return nil, err
		}
		sources = append(sources, source)
	}
	return sources, rows.Err()
}

func allTopics(ctx context.Context, q queryer) ([]Topic, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, sync_id, name, created_at, updated_at, deleted_at, hidden_from_daily, archived_at FROM topics ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	topics := make([]Topic, 0)
	for rows.Next() {
		var topic Topic
		if err := rows.Scan(&topic.ID, &topic.SyncID, &topic.Name, &topic.CreatedAt, &topic.UpdatedAt, &topic.DeletedAt, &topic.HiddenFromDaily, &topic.ArchivedAt); err != nil {
			return nil, err
		}
		topics = append(topics, topic)
	}
	return topics, rows.Err()
}

func allTopicMemberships(ctx context.Context, q queryer) ([]TopicMembership, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, sync_id, topic_id, note_id, pinned, created_at, updated_at, deleted_at FROM topic_memberships ORDER BY topic_id ASC, created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	memberships := make([]TopicMembership, 0)
	for rows.Next() {
		var membership TopicMembership
		if err := rows.Scan(&membership.ID, &membership.SyncID, &membership.TopicID, &membership.NoteID, &membership.Pinned, &membership.CreatedAt, &membership.UpdatedAt, &membership.DeletedAt); err != nil {
			return nil, err
		}
		memberships = append(memberships, membership)
	}
	return memberships, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func getNote(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id string) (Note, error) {
	row := q.QueryRowContext(ctx, `SELECT id, sync_id, title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at FROM notes WHERE id = ?`, id)
	note, err := scanNote(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Note{}, ErrNotFound
	}
	return note, err
}

func scanNote(row rowScanner) (Note, error) {
	var note Note
	var starred int
	var continued sql.NullString
	var deleted sql.NullString
	err := row.Scan(&note.ID, &note.SyncID, &note.Title, &note.Content, &starred, &continued, &note.Revision, &note.CreatedAt, &note.UpdatedAt, &deleted)
	if err != nil {
		return Note{}, err
	}
	note.Starred = starred != 0
	if continued.Valid {
		note.ContinuedFromID = &continued.String
	}
	if deleted.Valid {
		note.DeletedAt = &deleted.String
	}
	return note, nil
}

func insertRevision(ctx context.Context, tx *sql.Tx, note Note) error {
	hash := sha256.Sum256([]byte(note.Content))
	_, err := tx.ExecContext(ctx, `INSERT INTO note_revisions (note_id, revision, title, content, content_hash, starred, continued_from_id, deleted_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		note.ID, note.Revision, note.Title, note.Content, hex.EncodeToString(hash[:]),
		note.Starred, note.ContinuedFromID, note.DeletedAt, note.UpdatedAt)
	return err
}

func newSyncID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func validSyncID(id string) bool {
	if len(id) < 16 || len(id) > 128 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func hasColumn(tx *sql.Tx, table, column string) (bool, error) {
	var count int
	err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('`+table+`') WHERE name = ?`, column).Scan(&count)
	return count > 0, err
}

func migrate(db *sql.DB) error {
	var schemaVersion int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&schemaVersion); err != nil {
		return err
	}
	if schemaVersion >= 6 {
		return nil
	}

	// Disable foreign keys outside transaction so legacy tables can be rebuilt cleanly.
	if _, err := db.Exec(`PRAGMA foreign_keys = OFF`); err != nil {
		return err
	}
	defer func() { _, _ = db.Exec(`PRAGMA foreign_keys = ON`) }()

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	for _, stmt := range []string{
		`DROP TRIGGER IF EXISTS trg_notes_search_insert`,
		`DROP TRIGGER IF EXISTS trg_notes_search_update`,
		`DROP TRIGGER IF EXISTS trg_notes_search_delete`,
		`DROP TRIGGER IF EXISTS trg_note_sources_search_insert`,
		`DROP TRIGGER IF EXISTS trg_note_sources_search_update`,
		`DROP TRIGGER IF EXISTS trg_note_sources_search_delete`,
		`DROP TABLE IF EXISTS note_search`,
		`DROP TABLE IF EXISTS note_material_links`,
		`DROP TABLE IF EXISTS note_verifications`,
		`DROP INDEX IF EXISTS idx_notes_derived_from`,
	} {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}

	for _, column := range []struct{ name, definition string }{
		{"hidden_from_daily", "INTEGER NOT NULL DEFAULT 0 CHECK (hidden_from_daily IN (0, 1))"},
		{"archived_at", "TEXT"},
	} {
		exists, err := hasColumn(tx, "topics", column.name)
		if err != nil {
			return err
		}
		if !exists {
			if _, err := tx.Exec("ALTER TABLE topics ADD COLUMN " + column.name + " " + column.definition); err != nil {
				return err
			}
		}
	}

	hasSearchText, err := hasColumn(tx, "notes", "search_text")
	if err != nil {
		return err
	}
	hasKind, err := hasColumn(tx, "notes", "kind")
	if err != nil {
		return err
	}
	hasDerived, err := hasColumn(tx, "notes", "derived_from_id")
	if err != nil {
		return err
	}
	if hasSearchText || hasKind || hasDerived {
		if _, err := tx.Exec(`CREATE TABLE notes_new (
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
		)`); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO notes_new (id, sync_id, title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at)
			SELECT id, COALESCE(NULLIF(sync_id, ''), id), title, content, starred, continued_from_id, revision, created_at, updated_at, deleted_at FROM notes`); err != nil {
			return err
		}
		if _, err := tx.Exec(`DROP TABLE notes`); err != nil {
			return err
		}
		if _, err := tx.Exec(`ALTER TABLE notes_new RENAME TO notes`); err != nil {
			return err
		}
		for _, idx := range []string{
			`CREATE INDEX IF NOT EXISTS idx_notes_recent ON notes(deleted_at, created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_notes_starred ON notes(deleted_at, starred, created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_notes_continued_from ON notes(continued_from_id)`,
		} {
			if _, err := tx.Exec(idx); err != nil {
				return err
			}
		}
	}

	hasRevKind, err := hasColumn(tx, "note_revisions", "kind")
	if err != nil {
		return err
	}
	hasRevDerived, err := hasColumn(tx, "note_revisions", "derived_from_id")
	if err != nil {
		return err
	}
	if hasRevKind || hasRevDerived {
		if _, err := tx.Exec(`CREATE TABLE note_revisions_new (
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
		)`); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO note_revisions_new (note_id, revision, title, content, content_hash, starred, continued_from_id, deleted_at, created_at)
			SELECT note_id, revision, title, content, content_hash, starred, continued_from_id, deleted_at, created_at FROM note_revisions`); err != nil {
			return err
		}
		if _, err := tx.Exec(`DROP TABLE note_revisions`); err != nil {
			return err
		}
		if _, err := tx.Exec(`ALTER TABLE note_revisions_new RENAME TO note_revisions`); err != nil {
			return err
		}
	}

	hasSourceSearch, err := hasColumn(tx, "note_sources", "search_text")
	if err != nil {
		return err
	}
	if hasSourceSearch {
		if _, err := tx.Exec(`CREATE TABLE note_sources_new (
			note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
			url TEXT NOT NULL,
			title TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL
		)`); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO note_sources_new (note_id, url, title, updated_at) SELECT note_id, url, title, updated_at FROM note_sources`); err != nil {
			return err
		}
		if _, err := tx.Exec(`DROP TABLE note_sources`); err != nil {
			return err
		}
		if _, err := tx.Exec(`ALTER TABLE note_sources_new RENAME TO note_sources`); err != nil {
			return err
		}
	}

	for _, column := range []struct{ name, definition string }{
		{"alt_text", "TEXT NOT NULL DEFAULT ''"},
	} {
		exists, err := hasColumn(tx, "note_attachments", column.name)
		if err != nil {
			return err
		}
		if !exists {
			if _, err := tx.Exec("ALTER TABLE note_attachments ADD COLUMN " + column.name + " " + column.definition); err != nil {
				return err
			}
		}
	}

	if _, err := tx.Exec(`PRAGMA user_version = 6`); err != nil {
		return err
	}
	return tx.Commit()
}
