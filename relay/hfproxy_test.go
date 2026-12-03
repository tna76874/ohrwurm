package main

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeHF liefert eine große Datei langsam aus und zählt die Abrufe.
func fakeHF(t *testing.T, body []byte) (*httptest.Server, *atomic.Int32) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/org/tiny-0.5B/resolve/main/onnx/model_q4f16.onnx" {
			http.NotFound(w, r)
			return
		}
		hits.Add(1)
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		for i := 0; i < len(body); i += 64 << 10 {
			_, _ = w.Write(body[i:min(i+64<<10, len(body))])
			w.(http.Flusher).Flush()
			time.Sleep(5 * time.Millisecond)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func newTestProxy(t *testing.T, upstream string, minFree int64) *hfProxy {
	cfg := Config{
		HFBase:         upstream,
		HFModels:       []string{"org/tiny-0.5B"},
		HFCacheDir:     t.TempDir(),
		HFCacheTTL:     time.Hour,
		HFCacheMax:     1 << 30,
		HFCacheMinFree: minFree,
	}
	return newHFProxy(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func get(t *testing.T, h http.Handler, path string) (int, []byte) {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec.Code, rec.Body.Bytes()
}

const modelPath = "/hf/org/tiny-0.5B/resolve/main/onnx/model_q4f16.onnx"

func TestHFProxySharesOneDownload(t *testing.T) {
	body := bytes.Repeat([]byte("0123456789abcdef"), 1<<16) // 1 MiB
	up, hits := fakeHF(t, body)
	p := newTestProxy(t, up.URL, 0)

	// Drei Clients im selben Zeitfenster – einer kommt erst mitten im Download dazu.
	var wg sync.WaitGroup
	results := make([][]byte, 3)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			time.Sleep(time.Duration(i) * 20 * time.Millisecond)
			code, b := get(t, p, modelPath)
			if code != http.StatusOK {
				t.Errorf("client %d: HTTP %d", i, code)
			}
			results[i] = b
		}(i)
	}
	wg.Wait()
	for i, b := range results {
		if !bytes.Equal(b, body) {
			t.Fatalf("client %d: %d Bytes statt %d", i, len(b), len(body))
		}
	}
	if n := hits.Load(); n != 1 {
		t.Fatalf("Upstream %d-mal abgerufen, erwartet 1", n)
	}
	// Danach kommt die Datei aus dem Puffer.
	if code, b := get(t, p, modelPath); code != http.StatusOK || !bytes.Equal(b, body) || hits.Load() != 1 {
		t.Fatalf("Cache-Treffer erwartet: HTTP %d, %d Bytes, %d Abrufe", code, len(b), hits.Load())
	}
	if _, err := os.Stat(filepath.Join(p.dir, "org", "tiny-0.5B", "onnx", "model_q4f16.onnx")); err != nil {
		t.Fatal(err)
	}
}

func TestHFProxyRejectsUnknownReposAndFiles(t *testing.T) {
	up, hits := fakeHF(t, []byte("x"))
	p := newTestProxy(t, up.URL, 0)
	for path, want := range map[string]int{
		"/hf/evil/repo-1B/resolve/main/onnx/model.onnx":          http.StatusForbidden,
		"/hf/org/tiny-0.5B/resolve/main/../../etc/passwd":        http.StatusNotFound,
		"/hf/org/tiny-0.5B/resolve/dev/onnx/model_q4f16.onnx":    http.StatusNotFound,
		"/hf/org/tiny-0.5B/resolve/main/script.sh":               http.StatusNotFound,
		"/hf/org/tiny-0.5B/resolve/main/onnx/missing_q4f16.onnx": http.StatusNotFound,
	} {
		if code, _ := get(t, p, path); code != want {
			t.Errorf("%s: HTTP %d, erwartet %d", path, code, want)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("Upstream wurde für unzulässige Anfragen abgerufen")
	}
}

func TestHFProxyPassesThroughWhenDiskIsFull(t *testing.T) {
	body := bytes.Repeat([]byte("z"), 300<<10)
	up, hits := fakeHF(t, body)
	p := newTestProxy(t, up.URL, 1<<62) // Reserve größer als jede Platte
	for i := 0; i < 2; i++ {
		code, b := get(t, p, modelPath)
		if code != http.StatusOK || !bytes.Equal(b, body) {
			t.Fatalf("Durchreichen: HTTP %d, %d Bytes", code, len(b))
		}
	}
	if hits.Load() < 2 {
		t.Fatalf("ohne Puffer muss jeder Abruf zum Upstream gehen")
	}
	if _, err := os.Stat(filepath.Join(p.dir, "org")); err == nil {
		t.Fatal("bei voller Platte darf nichts gepuffert werden")
	}
}

func TestHFProxySweepRespectsMax(t *testing.T) {
	p := newTestProxy(t, "http://unused", 0)
	p.max = 150
	old := time.Now().Add(-time.Minute)
	for i, name := range []string{"a.onnx", "b.onnx"} {
		path := filepath.Join(p.dir, "org", "m", name)
		_ = os.MkdirAll(filepath.Dir(path), 0o755)
		_ = os.WriteFile(path, make([]byte, 100), 0o644)
		_ = os.Chtimes(path, old.Add(time.Duration(i)*time.Second), old.Add(time.Duration(i)*time.Second))
	}
	p.sweep(time.Now())
	if _, err := os.Stat(filepath.Join(p.dir, "org", "m", "a.onnx")); err == nil {
		t.Fatal("älteste Datei hätte weichen müssen")
	}
	if _, err := os.Stat(filepath.Join(p.dir, "org", "m", "b.onnx")); err != nil {
		t.Fatal("jüngere Datei hätte bleiben müssen")
	}
	if n, err := parseBytes("1.5GB"); err != nil || n != 3<<29 {
		t.Fatalf("parseBytes: %d %v", n, err)
	}
}
