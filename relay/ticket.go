package main

// Download-Tickets: Modelle (lokal unter /models/ und über den Hugging-Face-
// Proxy unter /hf/) bekommen nur angemeldete Clients – sonst wäre der Relay
// ein offener Download-Proxy.
//
// Der Client tauscht sein ID-Token (dasselbe, das der Relay beim WebSocket-Login
// prüft) per POST /api/ticket gegen ein kurzlebiges, HMAC-signiertes Ticket.
// Es liegt als HttpOnly-/Secure-/SameSite=Strict-Cookie im Browser; die
// Web Worker von Whisper und Schwarm-KI schicken es bei jedem Modell-Abruf
// automatisch mit. Der Schlüssel entsteht bei jedem Start neu.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

const ticketCookie = "ohrwurm_dl"

type tickets struct {
	key []byte
	ttl time.Duration
	v   Verifier
	log *slog.Logger
	now func() time.Time
}

func newTickets(v Verifier, ttl time.Duration, log *slog.Logger) *tickets {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic(err)
	}
	return &tickets{key: key, ttl: ttl, v: v, log: log, now: time.Now}
}

func (t *tickets) sign(exp int64) string {
	payload := binary.BigEndian.AppendUint64(nil, uint64(exp))
	mac := hmac.New(sha256.New, t.key)
	mac.Write(payload)
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (t *tickets) valid(r *http.Request) bool {
	c, err := r.Cookie(ticketCookie)
	if err != nil {
		return false
	}
	p, s, ok := strings.Cut(c.Value, ".")
	if !ok {
		return false
	}
	payload, err1 := base64.RawURLEncoding.DecodeString(p)
	sig, err2 := base64.RawURLEncoding.DecodeString(s)
	if err1 != nil || err2 != nil || len(payload) != 8 {
		return false
	}
	mac := hmac.New(sha256.New, t.key)
	mac.Write(payload)
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return false
	}
	return t.now().Unix() < int64(binary.BigEndian.Uint64(payload))
}

// issue: POST /api/ticket mit „Authorization: Bearer <ID-Token>“.
func (t *tickets) issue(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" || len(token) > 16<<10 {
		http.Error(w, "Anmeldung erforderlich", http.StatusUnauthorized)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	id, err := t.v.Verify(ctx, token)
	if err != nil {
		t.log.Info("Download-Ticket abgelehnt", "err", err)
		http.Error(w, "Anmeldung fehlgeschlagen", http.StatusUnauthorized)
		return
	}
	exp := t.now().Add(t.ttl)
	http.SetCookie(w, &http.Cookie{
		Name:     ticketCookie,
		Value:    t.sign(exp.Unix()),
		Path:     "/",
		Expires:  exp,
		MaxAge:   int(t.ttl.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"exp": exp.Unix(), "user": id.Name})
}

// require lässt nur Anfragen mit gültigem Ticket durch.
func (t *tickets) require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !t.valid(r) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Modelle nur für angemeldete Geräte", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}
