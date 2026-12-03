package main

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestModelDownloadsRequireLogin(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	models := t.TempDir()
	_ = os.MkdirAll(filepath.Join(models, "onnx-community", "whisper-base"), 0o755)
	_ = os.WriteFile(filepath.Join(models, "onnx-community", "whisper-base", "config.json"), []byte(`{"model_type":"whisper"}`), 0o644)

	cfg := Config{AuthMode: "dev", ModelsDir: models, LLMSources: []string{"hf", "relay", "local"}, HFBase: "http://127.0.0.1:1", HFModels: []string{"org/m"}, HFCacheDir: t.TempDir(), HFCacheTTL: time.Hour}
	hub := NewHub(devVerifier{}, time.Hour, log)
	srv := httptest.NewServer(newRouter(cfg, hub, log))
	defer srv.Close()
	local := srv.URL + "/models/onnx-community/whisper-base/config.json"
	hf := srv.URL + "/hf/org/m/resolve/main/config.json"

	do := func(method, url, auth string, cookies ...*http.Cookie) *http.Response {
		req, _ := http.NewRequest(method, url, nil)
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp
	}

	// Ohne Anmeldung: nichts.
	for _, u := range []string{local, hf} {
		if r := do("GET", u, ""); r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s ohne Ticket: HTTP %d", u, r.StatusCode)
		}
	}
	// Gefälschtes Ticket und falsche Anmeldung: nichts.
	if r := do("GET", local, "", &http.Cookie{Name: ticketCookie, Value: "AAAAAAAAAAA.BBBB"}); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("gefälschtes Ticket: HTTP %d", r.StatusCode)
	}
	if r := do("POST", srv.URL+"/api/ticket", "Bearer kein-dev-token"); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("ungültige Anmeldung: HTTP %d", r.StatusCode)
	}
	if r := do("GET", srv.URL+"/api/ticket", "Bearer dev:Anna"); len(r.Cookies()) > 0 {
		t.Fatal("Ticket nur per POST")
	}

	// Angemeldet: Ticket holen, dann geht der Download.
	r := do("POST", srv.URL+"/api/ticket", "Bearer dev:Anna")
	if r.StatusCode != http.StatusOK {
		t.Fatalf("Ticket: HTTP %d", r.StatusCode)
	}
	var ticket *http.Cookie
	for _, c := range r.Cookies() {
		if c.Name == ticketCookie {
			ticket = c
		}
	}
	if ticket == nil || !ticket.HttpOnly || !ticket.Secure || ticket.SameSite != http.SameSiteStrictMode {
		t.Fatalf("Ticket-Cookie fehlt oder ist nicht abgesichert: %+v", ticket)
	}
	if r := do("GET", local, "", ticket); r.StatusCode != http.StatusOK {
		t.Fatalf("lokales Modell mit Ticket: HTTP %d", r.StatusCode)
	}
	// /hf/ ist erreichbar (Upstream gibt es im Test nicht → 502, aber eben nicht 401).
	if r := do("GET", hf, "", ticket); r.StatusCode == http.StatusUnauthorized {
		t.Fatal("HF-Proxy mit Ticket abgelehnt")
	}

	// Manipuliertes Ablaufdatum wird erkannt.
	parts := strings.SplitN(ticket.Value, ".", 2)
	forged := &http.Cookie{Name: ticketCookie, Value: "AAAAAAAAAAA" + parts[0][11:] + "." + parts[1]}
	if forged.Value != ticket.Value {
		if r := do("GET", local, "", forged); r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("manipuliertes Ticket: HTTP %d", r.StatusCode)
		}
	}
}

func TestTicketExpires(t *testing.T) {
	tk := newTickets(devVerifier{}, time.Minute, slog.New(slog.NewTextHandler(io.Discard, nil)))
	now := time.Now()
	tk.now = func() time.Time { return now }
	req := httptest.NewRequest("GET", "/", nil)
	req.AddCookie(&http.Cookie{Name: ticketCookie, Value: tk.sign(now.Add(time.Minute).Unix())})
	if !tk.valid(req) {
		t.Fatal("frisches Ticket ungültig")
	}
	tk.now = func() time.Time { return now.Add(2 * time.Minute) }
	if tk.valid(req) {
		t.Fatal("abgelaufenes Ticket gültig")
	}
}
