package app

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"thoughtglean/internal/attachments"
	"thoughtglean/internal/store"
)

type App struct {
	store          *store.Store
	attachments    *attachments.Store
	webUI          fs.FS
	oidc           *oidcLogin
	ownerToken     []byte
	version        string
	trustedOrigins map[string]struct{}
	handler        http.Handler
}

func (a *App) SetAttachmentStore(attachmentStore *attachments.Store) {
	a.attachments = attachmentStore
}

// SetWebUI configures the embedded static frontend served on non-API routes.
func (a *App) SetWebUI(assets fs.FS) {
	a.webUI = assets
}

// SetOwnerToken enables the single-owner authentication mode used by the
// server-backed application. The token is exchanged for an HttpOnly cookie
// and is never stored in browser JavaScript storage.
func (a *App) SetOwnerToken(token string) { a.ownerToken = []byte(token) }

// SetVersion exposes the build version through the health endpoint so the
// owner can verify which server build is currently serving the application.
func (a *App) SetVersion(version string) { a.version = version }

func New(noteStore *store.Store) *App {
	app := &App{store: noteStore, version: "dev", trustedOrigins: make(map[string]struct{})}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", app.health)
	mux.HandleFunc("GET /api/sync/snapshot", app.syncSnapshot)
	mux.HandleFunc("POST /api/sync/apply", app.applyLocalSyncEvent)
	mux.HandleFunc("POST /api/sync/attachments", app.applyLocalSyncAttachment)
	mux.HandleFunc("GET /api/auth/status", app.authStatus)
	mux.HandleFunc("POST /api/auth/token", app.loginWithOwnerToken)
	mux.HandleFunc("GET /api/auth/oidc/login", app.beginOIDCLogin)
	mux.HandleFunc("GET /api/auth/oidc/callback", app.finishOIDCLogin)
	mux.HandleFunc("POST /api/auth/logout", app.logout)
	mux.HandleFunc("GET /api/attachments/{id}", app.serveAttachment)
	mux.HandleFunc("/", app.serveWebUI)
	app.handler = securityHeaders(app.sameOrigin(app.requireAuthentication(mux)))
	return app
}

func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.handler.ServeHTTP(w, r)
}

func (a *App) serveWebUI(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || a.webUI == nil {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if clean == "" {
		clean = "index.html"
	}
	if strings.HasPrefix(clean, ".") || strings.Contains(clean, "/.") {
		http.NotFound(w, r)
		return
	}
	if strings.HasPrefix(clean, "dist/") {
		if !fileExists(a.webUI, clean) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		serveFSFile(w, r, a.webUI, clean)
		return
	}
	if clean == "sw.js" || clean == "manifest.webmanifest" {
		if !fileExists(a.webUI, clean) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		serveFSFile(w, r, a.webUI, clean)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	if fileExists(a.webUI, clean) {
		serveFSFile(w, r, a.webUI, clean)
		return
	}
	if !fileExists(a.webUI, "index.html") {
		http.NotFound(w, r)
		return
	}
	serveFSFile(w, r, a.webUI, "index.html")
}

func fileExists(assets fs.FS, name string) bool {
	info, err := fs.Stat(assets, name)
	return err == nil && !info.IsDir()
}

func serveFSFile(w http.ResponseWriter, r *http.Request, assets fs.FS, name string) {
	file, err := assets.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	if seeker, ok := file.(io.ReadSeeker); ok {
		http.ServeContent(w, r, name, time.Time{}, seeker)
		return
	}
	data, err := io.ReadAll(file)
	if err != nil {
		http.Error(w, "internal server error", http.StatusInternalServerError)
		return
	}
	http.ServeContent(w, r, name, time.Time{}, strings.NewReader(string(data)))
}

func (a *App) health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": a.version})
}

// syncSnapshot returns the authoritative plaintext state for the owner's
// devices. A full snapshot keeps the contract intentionally simple: personal
// libraries are small, and the complete server state is easy to recover,
// inspect and evolve.
func (a *App) syncSnapshot(w http.ResponseWriter, r *http.Request) {
	backup, err := a.store.BackupData(r.Context())
	if err != nil {
		writeAPIError(w, err)
		return
	}
	items, err := a.store.ListAllAttachments(r.Context())
	if err != nil {
		writeAPIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"generatedAt":      backup.GeneratedAt,
		"notes":            backup.Notes,
		"sources":          backup.Sources,
		"topics":           backup.Topics,
		"topicMemberships": backup.TopicMemberships,
		"attachments":      items,
	})
}

func (a *App) applyLocalSyncEvent(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Kind                string                `json:"kind"`
		Note                store.Note            `json:"note"`
		NoteSyncID          string                `json:"noteSyncId"`
		AttachmentSyncID    string                `json:"attachmentSyncId"`
		AttachmentAltText   string                `json:"altText"`
		ContinuedFromSyncID string                `json:"continuedFromSyncId"`
		Source              store.NoteSource      `json:"source"`
		Topic               store.Topic           `json:"topic"`
		TopicMembership     store.TopicMembership `json:"membership"`
		TopicSyncID         string                `json:"topicSyncId"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeAPIError(w, err)
		return
	}
	switch body.Kind {
	case "source.upsert":
		note, err := a.store.GetNoteBySyncID(r.Context(), body.NoteSyncID)
		if err != nil {
			writeAPIError(w, err)
			return
		}
		if _, err := a.store.SetNoteSource(r.Context(), note.ID, body.Source); err != nil {
			writeAPIError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "topic.upsert":
		if _, err := a.store.ApplyRemoteTopic(r.Context(), body.Topic); err != nil {
			writeAPIError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "topic-membership.upsert":
		if _, err := a.store.ApplyRemoteTopicMembership(r.Context(), body.TopicMembership, body.TopicSyncID, body.NoteSyncID); err != nil {
			writeAPIError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "attachment.delete":
		attachment, err := a.store.GetAttachmentBySyncID(r.Context(), body.AttachmentSyncID)
		if errors.Is(err, store.ErrNotFound) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if err != nil {
			writeAPIError(w, err)
			return
		}
		if err := a.store.DeleteAttachmentBySyncID(r.Context(), body.AttachmentSyncID); err != nil && !errors.Is(err, store.ErrNotFound) {
			writeAPIError(w, err)
			return
		}
		if a.attachments != nil {
			count, err := a.store.AttachmentReferenceCount(r.Context(), attachment.ContentHash)
			if err != nil {
				writeAPIError(w, err)
				return
			}
			if count == 0 {
				if err := a.attachments.Delete(attachment.ContentHash); err != nil {
					log.Printf("remove unreferenced attachment %s: %v", attachment.ContentHash, err)
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case "attachment.update":
		if err := a.store.UpdateAttachmentAltBySyncID(r.Context(), body.AttachmentSyncID, body.AttachmentAltText); err != nil {
			writeAPIError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "note.upsert":
		note, err := a.store.ApplyRemoteNote(r.Context(), body.Note, body.ContinuedFromSyncID)
		if err != nil {
			writeAPIError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"note": note})
	default:
		writeAPIError(w, &clientError{Status: http.StatusBadRequest, Message: "unsupported sync event"})
	}
}

func (a *App) applyLocalSyncAttachment(w http.ResponseWriter, r *http.Request) {
	if a.attachments == nil {
		writeAPIError(w, &clientError{Status: http.StatusServiceUnavailable, Message: "attachments are not configured"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, attachments.MaxImageSize+(1<<20))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		writeAPIError(w, &clientError{Status: http.StatusBadRequest, Message: "invalid synced image"})
		return
	}
	note, err := a.store.GetNoteBySyncID(r.Context(), r.FormValue("noteSyncId"))
	if err != nil {
		writeAPIError(w, err)
		return
	}
	file, header, err := r.FormFile("image")
	if err != nil {
		writeAPIError(w, &clientError{Status: http.StatusBadRequest, Message: "image file is required"})
		return
	}
	defer file.Close()
	saved, err := a.attachments.Save(file)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	item, err := a.store.AddAttachment(r.Context(), store.Attachment{
		SyncID:       r.FormValue("syncId"),
		NoteID:       note.ID,
		ContentHash:  saved.Hash,
		OriginalName: header.Filename,
		AltText:      r.FormValue("altText"),
		MIMEType:     header.Header.Get("Content-Type"),
		ByteSize:     saved.Size,
	})
	if err != nil {
		// The identical content may already be present after a repeated pull.
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeAPIError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"attachment": item})
}

func (a *App) authStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	authenticated, err := a.hasAuthenticatedSession(r)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"oidcEnabled": a.oidc != nil, "authenticated": authenticated, "tokenLoginEnabled": len(a.ownerToken) != 0})
}

func (a *App) loginWithOwnerToken(w http.ResponseWriter, r *http.Request) {
	if len(a.ownerToken) == 0 {
		writeAPIError(w, &clientError{Status: http.StatusServiceUnavailable, Message: "owner login is not configured"})
		return
	}
	var body struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeAPIError(w, err)
		return
	}
	provided := []byte(body.Token)
	if len(provided) != len(a.ownerToken) || subtle.ConstantTimeCompare(provided, a.ownerToken) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "访问密钥不正确"})
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "thoughtglean_session", Value: a.ownerSessionToken(), Path: "/", MaxAge: 30 * 24 * 60 * 60, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: a.sessionIsSecure(r)})
	writeJSON(w, http.StatusOK, map[string]bool{"authenticated": true})
}

func (a *App) ownerSessionToken() string {
	digest := sha256.Sum256(append(append([]byte(nil), a.ownerToken...), []byte("\x00ThoughtGlean owner session v1")...))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

func (a *App) hasOwnerSession(r *http.Request) bool {
	if len(a.ownerToken) == 0 {
		return false
	}
	cookie, err := r.Cookie("thoughtglean_session")
	if err != nil {
		return false
	}
	expected := a.ownerSessionToken()
	return len(cookie.Value) == len(expected) && subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(expected)) == 1
}

func (a *App) hasAuthenticatedSession(r *http.Request) (bool, error) {
	if a.hasOwnerSession(r) {
		return true, nil
	}
	cookie, err := r.Cookie("thoughtglean_session")
	if err != nil {
		return false, nil
	}
	if a.oidc == nil {
		return false, nil
	}
	return a.store.ValidateOIDCSession(r.Context(), cookie.Value, a.oidc.scope)
}

func requestIsHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func (a *App) logout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie("thoughtglean_session"); err == nil {
		if !a.hasOwnerSession(r) {
			if err := a.store.DeleteOIDCSession(r.Context(), cookie.Value); err != nil {
				writeAPIError(w, err)
				return
			}
		}
	}
	http.SetCookie(w, &http.Cookie{Name: "thoughtglean_session", Value: "", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: a.sessionIsSecure(r)})
	w.WriteHeader(http.StatusNoContent)
}

func (a *App) serveAttachment(w http.ResponseWriter, r *http.Request) {
	if a.attachments == nil {
		http.NotFound(w, r)
		return
	}
	id := r.PathValue("id")
	if len(id) < 16 || len(id) > 128 {
		http.NotFound(w, r)
		return
	}
	item, err := a.store.GetAttachment(r.Context(), id)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	file, err := a.attachments.Open(item.ContentHash)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	defer file.Close()
	w.Header().Set("Content-Type", item.MIMEType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": item.OriginalName}))
	http.ServeContent(w, r, item.OriginalName, time.Time{}, file)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return &clientError{Status: http.StatusUnsupportedMediaType, Message: "Content-Type must be application/json"}
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		return &clientError{Status: http.StatusBadRequest, Message: fmt.Sprintf("invalid JSON: %v", err)}
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return &clientError{Status: http.StatusBadRequest, Message: "invalid JSON: request body must contain exactly one JSON value"}
	}
	return nil
}

type clientError struct {
	Status  int
	Message string
}

func (e *clientError) Error() string { return e.Message }

func writeAPIError(w http.ResponseWriter, err error) {
	var requestErr *clientError
	var validationErr *store.ValidationError
	switch {
	case errors.As(err, &requestErr):
		writeJSON(w, requestErr.Status, map[string]string{"error": requestErr.Error()})
	case errors.Is(err, store.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.As(err, &validationErr):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": validationErr.Error()})
	default:
		log.Printf("request failed: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func normalizeOrigin(value string) (string, error) {
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("invalid HTTP origin %q", value)
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host), nil
}

func (a *App) originAllowed(origin string, r *http.Request) bool {
	canonical, err := normalizeOrigin(origin)
	if err != nil {
		return false
	}
	requestScheme := "http"
	if requestIsHTTPS(r) {
		requestScheme = "https"
	}
	requestOrigin, err := normalizeOrigin(requestScheme + "://" + r.Host)
	if err == nil && canonical == requestOrigin {
		return true
	}
	_, trusted := a.trustedOrigins[canonical]
	return trusted
}

func (a *App) sameOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost || r.Method == http.MethodPatch || r.Method == http.MethodDelete || r.Method == http.MethodPut {
			if origin := r.Header.Get("Origin"); origin != "" {
				if !a.originAllowed(origin, r) {
					writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin writes are not allowed"})
					return
				}
			} else if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin writes are not allowed"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}

func (a *App) requireAuthentication(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api/health" {
			next.ServeHTTP(w, r)
			return
		}
		if isPublicAuthRoute(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		authenticated, err := a.hasAuthenticatedSession(r)
		if err != nil {
			writeAPIError(w, err)
			return
		}
		if authenticated {
			next.ServeHTTP(w, r)
			return
		}
		if a.oidc == nil && len(a.ownerToken) == 0 {
			next.ServeHTTP(w, r)
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "需要登录"})
	})
}

func isPublicAuthRoute(path string) bool {
	switch path {
	case "/api/auth/status", "/api/auth/token", "/api/auth/oidc/login", "/api/auth/oidc/callback", "/api/auth/logout":
		return true
	default:
		return false
	}
}
