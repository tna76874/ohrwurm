// Ohrwurm-Relay: vermittelt verschlüsselte Nachrichten zwischen Clients.
//
// Der Relay sieht niemals Klartext. Er kennt nur Sessions, Peer-IDs,
// öffentliche Schlüssel und undurchsichtige Chiffrat-Strings. Audio und
// Transkripte bleiben auf den Clients.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// version wird beim Build per -ldflags gesetzt.
var version = "dev"

type Config struct {
	Addr        string
	TLSCert     string
	TLSKey      string
	AuthMode    string // "oidc" | "dev"
	Issuer      string // erwarteter iss-Claim, auch vom Browser genutzt
	InternalURL string // optional: Basis-URL, unter der der Relay den IdP erreicht
	ClientID    string
	Scopes      string
	LLMOrigins  []string
	ModelsDir   string
	SessionTTL  time.Duration

	// Textmodelle der Schwarm-KI: woher dürfen die Browser sie laden?
	//   hf    – direkt von Hugging Face (CSP erlaubt dann HF und dessen CDN)
	//   relay – über diesen Relay (lädt von HF, gemeinsamer Puffer)
	//   local – aus OHRWURM_MODELS_DIR
	// Schwarm-KI (Textmodelle im Browser): standardmäßig aus – die Modelle, die im
	// Browser laufen, sind für Korrekturen und Zusammenfassungen noch zu schwach.
	Swarm          bool
	LLMSources     []string
	HFBase         string
	HFModels       []string
	HFCacheDir     string
	HFCacheTTL     time.Duration
	HFCacheMax     int64
	HFCacheMinFree int64 // so viel bleibt auf der Platte immer frei
}

// defaultHFModels: Textmodelle, die im Browser laufen (siehe client/src/swarm/catalog.ts).
const defaultHFModels = "HuggingFaceTB/SmolLM2-360M-Instruct onnx-community/Qwen2.5-0.5B-Instruct onnx-community/Qwen3-0.6B-ONNX " +
	"onnx-community/gemma-3-1b-it-ONNX onnx-community/Llama-3.2-1B-Instruct-ONNX onnx-community/Qwen2.5-1.5B-Instruct"

// parseBytes versteht „20GB“, „500MB“, „0“ (aus) und reine Bytezahlen.
func parseBytes(s string) (int64, error) {
	s = strings.ToUpper(strings.TrimSpace(s))
	mult := int64(1)
	for _, u := range []struct {
		suffix string
		m      int64
	}{{"TB", 1 << 40}, {"GB", 1 << 30}, {"MB", 1 << 20}, {"KB", 1 << 10}, {"B", 1}} {
		if strings.HasSuffix(s, u.suffix) {
			s, mult = strings.TrimSpace(strings.TrimSuffix(s, u.suffix)), u.m
			break
		}
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || f < 0 {
		return 0, fmt.Errorf("ungültige Größe %q", s)
	}
	return int64(f * float64(mult)), nil
}

func env(k, def string) string {
	if v, ok := os.LookupEnv(k); ok && v != "" {
		return v
	}
	return def
}

func loadConfig() (Config, error) {
	c := Config{
		Addr:        env("OHRWURM_ADDR", ":8443"),
		TLSCert:     os.Getenv("OHRWURM_TLS_CERT"),
		TLSKey:      os.Getenv("OHRWURM_TLS_KEY"),
		AuthMode:    env("OHRWURM_AUTH", "oidc"),
		Issuer:      strings.TrimRight(os.Getenv("OHRWURM_OIDC_ISSUER"), "/"),
		InternalURL: strings.TrimRight(os.Getenv("OHRWURM_OIDC_INTERNAL_URL"), "/"),
		ClientID:    os.Getenv("OHRWURM_OIDC_CLIENT_ID"),
		Scopes:      env("OHRWURM_OIDC_SCOPES", "openid profile email"),
		ModelsDir:   env("OHRWURM_MODELS_DIR", "/models"),
	}
	ttl, err := time.ParseDuration(env("OHRWURM_SESSION_TTL", "24h"))
	if err != nil {
		return c, fmt.Errorf("OHRWURM_SESSION_TTL: %w", err)
	}
	c.SessionTTL = ttl

	switch strings.ToLower(env("OHRWURM_SWARM", "off")) {
	case "on", "true", "1", "yes":
		c.Swarm = true
	case "off", "false", "0", "no", "":
	default:
		return c, fmt.Errorf("OHRWURM_SWARM: on oder off erwartet")
	}
	for _, s := range strings.Fields(env("OHRWURM_LLM_SOURCES", "hf relay local")) {
		if s != "hf" && s != "relay" && s != "local" {
			return c, fmt.Errorf("OHRWURM_LLM_SOURCES: unbekannte Quelle %q (erlaubt: hf relay local)", s)
		}
		c.LLMSources = append(c.LLMSources, s)
	}
	if !c.Swarm {
		// Ohne Schwarm-KI auch kein Modell-Proxy und keine Hugging-Face-Freigabe in der CSP.
		c.LLMSources = nil
	}
	hfBase, err := parseOrigin(env("OHRWURM_HF_BASE", "https://huggingface.co"))
	if err != nil {
		return c, fmt.Errorf("OHRWURM_HF_BASE: %w", err)
	}
	c.HFBase = hfBase
	c.HFModels = strings.Fields(env("OHRWURM_HF_MODELS", defaultHFModels))
	c.HFCacheDir = env("OHRWURM_HF_CACHE_DIR", "/cache")
	if c.HFCacheTTL, err = time.ParseDuration(env("OHRWURM_HF_CACHE_TTL", "6h")); err != nil {
		return c, fmt.Errorf("OHRWURM_HF_CACHE_TTL: %w", err)
	}
	if c.HFCacheMax, err = parseBytes(env("OHRWURM_HF_CACHE_MAX", "20GB")); err != nil {
		return c, fmt.Errorf("OHRWURM_HF_CACHE_MAX: %w", err)
	}
	if c.HFCacheMinFree, err = parseBytes(env("OHRWURM_HF_CACHE_MIN_FREE", "500MB")); err != nil {
		return c, fmt.Errorf("OHRWURM_HF_CACHE_MIN_FREE: %w", err)
	}

	for _, o := range strings.Fields(env("OHRWURM_LLM_ORIGINS", "http://localhost:11434 http://127.0.0.1:11434 http://localhost:1234 http://127.0.0.1:1234")) {
		origin, err := parseOrigin(o)
		if err != nil {
			return c, fmt.Errorf("OHRWURM_LLM_ORIGINS: %w", err)
		}
		c.LLMOrigins = append(c.LLMOrigins, origin)
	}

	switch c.AuthMode {
	case "oidc":
		if c.Issuer == "" || c.ClientID == "" {
			return c, errors.New("OHRWURM_OIDC_ISSUER und OHRWURM_OIDC_CLIENT_ID sind im OIDC-Modus Pflicht")
		}
		if _, err := parseOrigin(c.Issuer); err != nil {
			return c, fmt.Errorf("OHRWURM_OIDC_ISSUER: %w", err)
		}
	case "dev":
	default:
		return c, fmt.Errorf("OHRWURM_AUTH muss 'oidc' oder 'dev' sein, nicht %q", c.AuthMode)
	}
	if (c.TLSCert == "") != (c.TLSKey == "") {
		return c, errors.New("OHRWURM_TLS_CERT und OHRWURM_TLS_KEY nur gemeinsam setzen")
	}
	return c, nil
}

// parseOrigin liefert scheme://host[:port] und lehnt alles ab, was in einer
// CSP-Direktive Schaden anrichten könnte.
func parseOrigin(s string) (string, error) {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || strings.ContainsAny(u.Host, " ;,'\"") {
		return "", fmt.Errorf("ungültiger Origin %q", s)
	}
	return u.Scheme + "://" + u.Host, nil
}

// healthcheck prüft den laufenden Server (für Docker-HEALTHCHECK im scratch-Image,
// das weder Shell noch curl enthält): `ohrwurm-relay healthcheck`.
func healthcheck() int {
	addr := env("OHRWURM_ADDR", ":8443")
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	scheme := "http"
	client := &http.Client{Timeout: 3 * time.Second}
	if os.Getenv("OHRWURM_TLS_CERT") != "" {
		scheme = "https"
		// Nur lokale Erreichbarkeit prüfen; das Zertifikat lautet auf den öffentlichen Namen.
		client.Transport = &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec
	}
	resp, err := client.Get(scheme + "://" + addr + "/healthz")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck())
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	cfg, err := loadConfig()
	if err != nil {
		log.Error("Konfiguration ungültig", "err", err)
		os.Exit(1)
	}

	var v Verifier
	if cfg.AuthMode == "dev" {
		log.Warn("DEV-ANMELDUNG AKTIV: Jeder kann sich mit beliebigem Namen anmelden. Nur für Tests!")
		v = devVerifier{}
	} else {
		v = newOIDCVerifier(cfg.Issuer, cfg.ClientID, cfg.InternalURL)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	hub := NewHub(v, cfg.SessionTTL, log)
	go hub.Janitor(ctx)

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           newRouter(cfg, hub, log),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()

	log.Info("Ohrwurm-Relay startet", "version", version, "addr", cfg.Addr, "tls", cfg.TLSCert != "", "auth", cfg.AuthMode, "llmOrigins", cfg.LLMOrigins)
	asr, llm := listModels(cfg.ModelsDir)
	if len(asr) == 0 {
		log.Warn("Keine Whisper-Modelle gefunden – die Spracherkennung ist nicht nutzbar", "dir", cfg.ModelsDir,
			"erwartet", cfg.ModelsDir+"/<org>/<modell>/config.json, z. B. onnx-community/whisper-base")
	} else {
		log.Info("Whisper-Modelle gefunden", "models", asr)
	}
	if len(llm) == 0 {
		log.Info("Keine Textmodelle gefunden – die Schwarm-KI ist aus", "erwartet", "z. B. onnx-community/Qwen2.5-0.5B-Instruct")
	} else {
		log.Info("Textmodelle für die Schwarm-KI gefunden", "models", llm)
	}
	if cfg.TLSCert != "" {
		err = srv.ListenAndServeTLS(cfg.TLSCert, cfg.TLSKey)
	} else {
		err = srv.ListenAndServe()
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("Server beendet", "err", err)
		os.Exit(1)
	}
}
