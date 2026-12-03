package main

import (
	"embed"
	"encoding/json"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// web/ wird beim Docker-Build mit dem gebauten Client befüllt.
//
//go:embed all:web
var webFS embed.FS

type publicConfig struct {
	Auth       string   `json:"auth"`
	Issuer     string   `json:"issuer,omitempty"`
	ClientID   string   `json:"clientId,omitempty"`
	Scopes     string   `json:"scopes,omitempty"`
	LLMOrigins []string `json:"llmOrigins"`
	Models     []string `json:"models"`
	// Textmodelle (ONNX) für die Schwarm-KI, laufen wie Whisper direkt im Browser.
	LLMModels []string `json:"llmModels"`
	// Woher die Browser Textmodelle laden dürfen (erste = Standard) und welche.
	Swarm      bool     `json:"swarm"`
	LLMSources []string `json:"llmSources"`
	HFBase     string   `json:"hfBase"`
	HFModels   []string `json:"hfModels"`
}

func has(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func newRouter(cfg Config, hub *Hub, log *slog.Logger) http.Handler {
	web, err := fs.Sub(webFS, "web")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET /ws", hub)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, _ *http.Request) {
		asr, llm := listModels(cfg.ModelsDir)
		pc := publicConfig{Swarm: cfg.Swarm, Auth: cfg.AuthMode, LLMOrigins: cfg.LLMOrigins, Models: asr, LLMModels: llm, LLMSources: cfg.LLMSources, HFBase: cfg.HFBase, HFModels: cfg.HFModels}
		if cfg.AuthMode == "oidc" {
			pc.Issuer, pc.ClientID, pc.Scopes = cfg.Issuer, cfg.ClientID, cfg.Scopes
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(pc)
	})
	// Modelle nur für angemeldete Clients (Download-Ticket) – kein offener Download-Proxy.
	tk := newTickets(hub.verifier, 24*time.Hour, log)
	mux.HandleFunc("POST /api/ticket", tk.issue)
	mux.Handle("GET /models/", tk.require(http.StripPrefix("/models/", modelsHandler(cfg.ModelsDir))))
	if has(cfg.LLMSources, "relay") {
		mux.Handle("GET /hf/", tk.require(newHFProxy(cfg, log)))
	}
	mux.Handle("GET /", spaHandler(web))
	return securityHeaders(cfg, mux)
}

// listModels findet Modelle in der Struktur <dir>/<org>/<name>/config.json und
// trennt Spracherkennung (model_type "whisper") von Textmodellen.
func listModels(dir string) (asr, llm []string) {
	asr, llm = []string{}, []string{}
	orgs, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, org := range orgs {
		if !org.IsDir() || strings.HasPrefix(org.Name(), ".") {
			continue
		}
		names, _ := os.ReadDir(filepath.Join(dir, org.Name()))
		for _, n := range names {
			if strings.HasPrefix(n.Name(), ".") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(dir, org.Name(), n.Name(), "config.json"))
			if err != nil {
				continue
			}
			var c struct {
				ModelType string `json:"model_type"`
			}
			_ = json.Unmarshal(raw, &c)
			id := org.Name() + "/" + n.Name()
			if c.ModelType == "whisper" || (c.ModelType == "" && strings.Contains(strings.ToLower(n.Name()), "whisper")) {
				asr = append(asr, id)
			} else {
				llm = append(llm, id)
			}
		}
	}
	sort.Strings(asr)
	sort.Strings(llm)
	return
}

func modelsHandler(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "" || strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r) // keine Verzeichnislisten
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=86400")
		files.ServeHTTP(w, r)
	})
}

func spaHandler(web fs.FS) http.Handler {
	files := http.FileServerFS(web)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p == "" || p == "index.html" {
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeFileFS(w, r, web, "index.html")
			return
		}
		if st, err := fs.Stat(web, p); err != nil || st.IsDir() {
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeFileFS(w, r, web, "index.html")
			return
		}
		if strings.HasPrefix(p, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}

var reHost = regexp.MustCompile(`^[A-Za-z0-9.\-:\[\]]{1,255}$`)

// securityHeaders erzwingt die Datenschutz-Zusage technisch: Der Browser darf
// nur mit diesem Server, dem IdP und den freigegebenen LLM-Endpunkten reden.
func securityHeaders(cfg Config, next http.Handler) http.Handler {
	idp := ""
	if cfg.AuthMode == "oidc" {
		idp, _ = parseOrigin(cfg.Issuer)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connect := []string{"'self'"}
		if reHost.MatchString(r.Host) {
			connect = append(connect, "wss://"+r.Host, "ws://"+r.Host)
		}
		if idp != "" {
			connect = append(connect, idp)
		}
		connect = append(connect, cfg.LLMOrigins...)
		if has(cfg.LLMSources, "hf") {
			// Modelle direkt von Hugging Face; die Dateien kommen per Redirect von dessen CDN.
			connect = append(connect, cfg.HFBase)
			if cfg.HFBase == "https://huggingface.co" {
				connect = append(connect, "https://*.huggingface.co", "https://*.hf.co")
			}
		}
		csp := strings.Join([]string{
			"default-src 'self'",
			"script-src 'self' 'wasm-unsafe-eval'",
			"worker-src 'self' blob:",
			"connect-src " + strings.Join(connect, " "),
			"img-src 'self' data: blob:",
			"style-src 'self' 'unsafe-inline'",
			"object-src 'none'",
			"base-uri 'none'",
			"frame-ancestors 'none'",
			"form-action 'none'",
		}, "; ")
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Embedder-Policy", "require-corp")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "microphone=(self), camera=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}
