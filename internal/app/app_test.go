package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"

	"thoughtglean/internal/store"
)

func testApp(t *testing.T) *App {
	t.Helper()
	noteStore, err := store.Open(filepath.Join(t.TempDir(), "thoughtglean.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { noteStore.Close() })
	return New(noteStore)
}

func TestHealthIncludesServerVersion(t *testing.T) {
	app := testApp(t)
	app.SetVersion("test-build")
	response := requestJSON(t, app, http.MethodGet, "/api/health", nil)
	if response.Code != http.StatusOK || !bytes.Contains(response.Body.Bytes(), []byte(`"version":"test-build"`)) {
		t.Fatalf("health status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestOwnerTokenProtectsPlaintextSync(t *testing.T) {
	app := testApp(t)
	app.SetOwnerToken("personal-test-token")

	blocked := requestJSON(t, app, http.MethodGet, "/api/sync/snapshot", nil)
	if blocked.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed snapshot status=%d body=%s", blocked.Code, blocked.Body.String())
	}
	wrong := requestJSON(t, app, http.MethodPost, "/api/auth/token", map[string]string{"token": "wrong"})
	if wrong.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token status=%d", wrong.Code)
	}
	login := requestJSON(t, app, http.MethodPost, "/api/auth/token", map[string]string{"token": "personal-test-token"})
	if login.Code != http.StatusOK || len(login.Result().Cookies()) != 1 {
		t.Fatalf("login status=%d cookies=%v body=%s", login.Code, login.Result().Cookies(), login.Body.String())
	}
	cookie := login.Result().Cookies()[0]
	note := store.Note{ID: "browser-local-id-00001", SyncID: "browser-sync-id-000001", Title: "服务端同步", Content: "明文同步内容", Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z"}
	applyRequest := httptest.NewRequest(http.MethodPost, "/api/sync/apply", bytes.NewBufferString(mustJSON(t, map[string]any{"kind": "note.upsert", "note": note})))
	applyRequest.Header.Set("Content-Type", "application/json")
	applyRequest.AddCookie(cookie)
	applied := httptest.NewRecorder()
	app.ServeHTTP(applied, applyRequest)
	if applied.Code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", applied.Code, applied.Body.String())
	}
	snapshotRequest := httptest.NewRequest(http.MethodGet, "/api/sync/snapshot", nil)
	snapshotRequest.AddCookie(cookie)
	snapshot := httptest.NewRecorder()
	app.ServeHTTP(snapshot, snapshotRequest)
	if snapshot.Code != http.StatusOK || !bytes.Contains(snapshot.Body.Bytes(), []byte("明文同步内容")) {
		t.Fatalf("snapshot status=%d body=%s", snapshot.Code, snapshot.Body.String())
	}
}

func TestWebUIServingAndCacheHeaders(t *testing.T) {
	app := testApp(t)
	app.SetWebUI(fstest.MapFS{
		"index.html":           {Data: []byte("<!doctype html><html><body>SPA</body></html>")},
		"dist/app.js":          {Data: []byte("console.log('ok')")},
		"sw.js":                {Data: []byte("self.addEventListener('fetch',()=>{})")},
		"manifest.webmanifest": {Data: []byte(`{"name":"ThoughtGlean"}`)},
	})

	index := requestJSON(t, app, http.MethodGet, "/", nil)
	if index.Code != http.StatusOK || index.Header().Get("Cache-Control") != "no-cache" || !bytes.Contains(index.Body.Bytes(), []byte("SPA")) {
		t.Fatalf("index status=%d cache=%q body=%s", index.Code, index.Header().Get("Cache-Control"), index.Body.String())
	}

	fallback := requestJSON(t, app, http.MethodGet, "/spaces/abc", nil)
	if fallback.Code != http.StatusOK || !bytes.Contains(fallback.Body.Bytes(), []byte("SPA")) {
		t.Fatalf("fallback status=%d body=%s", fallback.Code, fallback.Body.String())
	}

	asset := requestJSON(t, app, http.MethodGet, "/dist/app.js", nil)
	if asset.Code != http.StatusOK || asset.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("asset status=%d cache=%q", asset.Code, asset.Header().Get("Cache-Control"))
	}

	missingAsset := requestJSON(t, app, http.MethodGet, "/dist/missing.js", nil)
	if missingAsset.Code != http.StatusNotFound {
		t.Fatalf("missing asset status=%d", missingAsset.Code)
	}

	sw := requestJSON(t, app, http.MethodGet, "/sw.js", nil)
	if sw.Code != http.StatusOK || sw.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("sw status=%d cache=%q", sw.Code, sw.Header().Get("Cache-Control"))
	}

	unknownAPI := requestJSON(t, app, http.MethodGet, "/api/notes", nil)
	if unknownAPI.Code != http.StatusNotFound {
		t.Fatalf("unknown API status=%d", unknownAPI.Code)
	}
}

func TestJSONRequestBoundaries(t *testing.T) {
	app := testApp(t)

	trailingRequest := httptest.NewRequest(http.MethodPost, "/api/sync/apply", bytes.NewBufferString(
		`{"kind":"note.upsert"}{"kind":"note.upsert"}`,
	))
	trailingRequest.Header.Set("Content-Type", "application/json")
	trailingResponse := httptest.NewRecorder()
	app.ServeHTTP(trailingResponse, trailingRequest)
	if trailingResponse.Code != http.StatusBadRequest {
		t.Fatalf("trailing JSON status=%d body=%s", trailingResponse.Code, trailingResponse.Body.String())
	}

	plainRequest := httptest.NewRequest(http.MethodPost, "/api/sync/apply", bytes.NewBufferString(`{"kind":"note.upsert"}`))
	plainRequest.Header.Set("Content-Type", "text/plain")
	plainResponse := httptest.NewRecorder()
	app.ServeHTTP(plainResponse, plainRequest)
	if plainResponse.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("plain status=%d body=%s", plainResponse.Code, plainResponse.Body.String())
	}
}

func TestInternalErrorsAreHidden(t *testing.T) {
	app := testApp(t)
	if err := app.store.Close(); err != nil {
		t.Fatal(err)
	}
	response := requestJSON(t, app, http.MethodGet, "/api/sync/snapshot", nil)
	if response.Code != http.StatusInternalServerError || response.Body.String() != "{\"error\":\"internal server error\"}\n" {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestCrossOriginWriteChecksSchemeAndFetchMetadata(t *testing.T) {
	app := testApp(t)
	for name, configure := range map[string]func(*http.Request){
		"non HTTP origin":     func(request *http.Request) { request.Header.Set("Origin", "ftp://example.com") },
		"different HTTP host": func(request *http.Request) { request.Header.Set("Origin", "https://evil.example") },
		"cross-site fetch":    func(request *http.Request) { request.Header.Set("Sec-Fetch-Site", "cross-site") },
	} {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/api/sync/apply", bytes.NewBufferString(`{"kind":"note.upsert"}`))
			request.Header.Set("Content-Type", "application/json")
			configure(request)
			response := httptest.NewRecorder()
			app.ServeHTTP(response, request)
			if response.Code != http.StatusForbidden {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
		})
	}
}

func TestConfiguredOriginCanWriteThroughDevelopmentProxy(t *testing.T) {
	app := testApp(t)
	app.trustedOrigins["http://localhost:5173"] = struct{}{}
	note := store.Note{ID: "browser-local-id-00002", SyncID: "browser-sync-id-000002", Title: "标题", Content: "正文", Revision: 1, CreatedAt: "2026-08-11T00:00:00Z", UpdatedAt: "2026-08-11T00:00:00Z"}
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/sync/apply", bytes.NewBufferString(mustJSON(t, map[string]any{"kind": "note.upsert", "note": note})))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://localhost:5173")
	response := httptest.NewRecorder()
	app.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func requestJSON(t *testing.T, app *App, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var payload bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&payload).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &payload)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)
	return response
}
