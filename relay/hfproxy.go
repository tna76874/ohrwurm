package main

// Modell-Proxy: Der Relay lädt Textmodelle (ONNX) bei Bedarf von Hugging Face
// und reicht sie an die Browser weiter. So muss auf dem Host nichts vorab
// liegen, und die Clients brauchen keinen eigenen Internetzugang.
//
// Gemeinsamer Puffer: Fordern mehrere Clients im selben Zeitfenster dieselbe
// Datei an, gibt es genau EINEN Download vom Upstream. Er landet in einer
// wachsenden Datei im Cache-Verzeichnis, aus der alle Clients gleichzeitig
// lesen – auch die, die erst mitten im Download dazukommen. Fertige Dateien
// bleiben liegen, bis sie OHRWURM_HF_CACHE_TTL lang nicht mehr gebraucht wurden
// oder der Cache OHRWURM_HF_CACHE_MAX überschreitet (älteste zuerst).
//
// Die Platte des Hosts läuft nicht voll: Es bleibt immer mindestens
// OHRWURM_HF_CACHE_MIN_FREE frei (Standard: 500 MB).
// Reicht der Platz nicht, wird der Cache kleiner (älteste Dateien zuerst); reicht
// er auch dann nicht, wird die Datei ohne Puffer nur durchgereicht.
//
// Kein offener Proxy: nur freigegebene Repos (OHRWURM_HF_MODELS), nur
// Modell-/Tokenizer-Dateien, nur der Zweig main.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	reHFPath = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9_.-]{0,95})/([A-Za-z0-9][A-Za-z0-9_.-]{0,95})/resolve/main/((?:onnx/)?[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$`)
	reHFFile = regexp.MustCompile(`\.(json|onnx|onnx_data(_\d+)?|txt|jinja)$`)
)

type hfProxy struct {
	base    string
	repos   map[string]bool
	dir     string // "" = kein Puffer möglich, dann wird nur durchgereicht
	ttl     time.Duration
	max     int64
	minFree int64 // Reserve, die auf der Platte immer frei bleibt
	client  *http.Client
	log     *slog.Logger

	mu    sync.Mutex
	items map[string]*hfDownload // laufende Downloads
}

// hfDownload ist ein laufender Download, aus dem beliebig viele Clients lesen.
// statusNoSpace: kein Platz für den Puffer – Clients bekommen die Datei direkt durchgereicht.
const statusNoSpace = -1

type hfDownload struct {
	final string
	part  string
	ready chan struct{} // geschlossen, sobald Status und Größe bekannt sind

	mu      sync.Mutex
	status  int
	size    int64 // -1 = unbekannt
	ctype   string
	written int64
	done    bool
	err     error
	notify  chan struct{} // wird bei jedem Fortschritt geschlossen und ersetzt
}

func newHFProxy(cfg Config, log *slog.Logger) *hfProxy {
	p := &hfProxy{
		base:    strings.TrimRight(cfg.HFBase, "/"),
		repos:   map[string]bool{},
		ttl:     cfg.HFCacheTTL,
		max:     cfg.HFCacheMax,
		minFree: cfg.HFCacheMinFree,
		client:  &http.Client{Timeout: 3 * time.Hour},
		log:     log,
		items:   map[string]*hfDownload{},
	}
	for _, r := range cfg.HFModels {
		p.repos[r] = true
	}
	if cfg.HFCacheDir != "" {
		if err := os.MkdirAll(cfg.HFCacheDir, 0o755); err != nil {
			log.Warn("Modell-Puffer nicht nutzbar – Downloads werden nur durchgereicht", "dir", cfg.HFCacheDir, "err", err)
		} else {
			p.dir = cfg.HFCacheDir
			go p.janitor()
		}
	}
	return p
}

func (p *hfProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/hf/")
	m := reHFPath.FindStringSubmatch(rest)
	if m == nil || strings.Contains(rest, "..") || !reHFFile.MatchString(m[3]) {
		http.NotFound(w, r)
		return
	}
	repo, file := m[1]+"/"+m[2], m[3]
	if !p.repos[repo] {
		http.Error(w, "Modell nicht freigegeben (OHRWURM_HF_MODELS)", http.StatusForbidden)
		return
	}
	upstream := fmt.Sprintf("%s/%s/resolve/main/%s", p.base, repo, file)
	if p.dir == "" {
		p.passThrough(w, r, upstream)
		return
	}
	final := filepath.Join(p.dir, m[1], m[2], filepath.FromSlash(file))

	// 1. Schon vollständig im Puffer?
	if f, err := os.Open(final); err == nil {
		defer f.Close()
		st, _ := f.Stat()
		now := time.Now()
		_ = os.Chtimes(final, now, now) // „zuletzt gebraucht“ für TTL/LRU
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.Header().Set("Content-Type", contentType(file))
		http.ServeContent(w, r, "", st.ModTime(), f)
		return
	}

	// 2. Läuft schon ein Download? Dann mitlesen, sonst einen starten.
	d := p.download(final, upstream)
	select {
	case <-d.ready:
	case <-r.Context().Done():
		return
	}
	d.mu.Lock()
	status, size, ctype, derr := d.status, d.size, d.ctype, d.err
	d.mu.Unlock()
	if status == statusNoSpace {
		p.passThrough(w, r, upstream)
		return
	}
	if status != http.StatusOK {
		if status == 0 {
			status = http.StatusBadGateway
		}
		msg := http.StatusText(status)
		if derr != nil {
			msg = derr.Error()
		}
		http.Error(w, msg, status)
		return
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", "public, max-age=86400")
	if size >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	if r.Method == http.MethodHead {
		return
	}
	if err := d.follow(r.Context(), w); err != nil && !errors.Is(err, context.Canceled) {
		p.log.Warn("Modell-Download abgebrochen", "file", repo+"/"+file, "err", err)
	}
}

// download liefert den laufenden Download für final oder startet einen neuen.
func (p *hfProxy) download(final, upstream string) *hfDownload {
	p.mu.Lock()
	defer p.mu.Unlock()
	if d, ok := p.items[final]; ok {
		return d
	}
	d := &hfDownload{
		final:  final,
		part:   fmt.Sprintf("%s.part-%08x", final, rand.Uint32()),
		ready:  make(chan struct{}),
		size:   -1,
		notify: make(chan struct{}),
	}
	p.items[final] = d
	go p.fetch(d, upstream)
	return d
}

// fetch lädt die Datei vom Upstream in den Puffer. Läuft unabhängig von den
// anfragenden Clients weiter – andere wollen dieselbe Datei womöglich auch.
func (p *hfProxy) fetch(d *hfDownload, upstream string) {
	readyOnce := sync.OnceFunc(func() { close(d.ready) })
	finish := func(err error) {
		d.mu.Lock()
		d.done, d.err = true, err
		close(d.notify)
		d.notify = make(chan struct{})
		d.mu.Unlock()
		readyOnce()
		p.mu.Lock()
		delete(p.items, d.final)
		p.mu.Unlock()
	}
	start := time.Now()
	req, _ := http.NewRequest(http.MethodGet, upstream, nil)
	req.Header.Set("User-Agent", "ohrwurm-relay/"+version)
	resp, err := p.client.Do(req)
	if err != nil {
		d.mu.Lock()
		d.status = http.StatusBadGateway
		d.mu.Unlock()
		finish(fmt.Errorf("Upstream nicht erreichbar: %w", err))
		return
	}
	defer resp.Body.Close()
	d.mu.Lock()
	d.status, d.size, d.ctype = resp.StatusCode, resp.ContentLength, contentType(d.final)
	d.mu.Unlock()
	if resp.StatusCode != http.StatusOK {
		finish(fmt.Errorf("Upstream: HTTP %d", resp.StatusCode))
		return
	}
	if !p.makeRoom(resp.ContentLength) {
		p.log.Warn("Zu wenig Platz für den Modell-Puffer – Datei wird nur durchgereicht", "file", d.final, "bytes", resp.ContentLength)
		d.mu.Lock()
		d.status = statusNoSpace
		d.mu.Unlock()
		finish(nil)
		return
	}
	if err := os.MkdirAll(filepath.Dir(d.final), 0o755); err != nil {
		d.mu.Lock()
		d.status = http.StatusInternalServerError
		d.mu.Unlock()
		finish(err)
		return
	}
	f, err := os.Create(d.part)
	if err != nil {
		d.mu.Lock()
		d.status = http.StatusInternalServerError
		d.mu.Unlock()
		finish(err)
		return
	}
	readyOnce()
	p.log.Info("Modell wird geladen (gemeinsamer Puffer)", "file", d.final, "bytes", resp.ContentLength)
	buf := make([]byte, 1<<20)
	var werr error
	var sinceCheck int64
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				werr = err
				break
			}
			// Bei unbekannter Größe oder parallel wachsender Platte: regelmäßig nachmessen.
			if sinceCheck += int64(n); sinceCheck > 256<<20 {
				sinceCheck = 0
				if free, _ := diskSpace(p.dir); free >= 0 && free < p.reserve()/2 {
					werr = errors.New("Platte fast voll – Puffer-Download abgebrochen")
					break
				}
			}
			d.mu.Lock()
			d.written += int64(n)
			close(d.notify)
			d.notify = make(chan struct{})
			d.mu.Unlock()
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			werr = rerr
			break
		}
	}
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	d.mu.Lock()
	short := d.size >= 0 && d.written != d.size
	d.mu.Unlock()
	if werr == nil && short {
		werr = io.ErrUnexpectedEOF
	}
	if werr == nil {
		werr = os.Rename(d.part, d.final)
	}
	if werr != nil {
		_ = os.Remove(d.part)
		finish(werr)
		return
	}
	p.log.Info("Modell im Puffer", "file", d.final, "dauer", time.Since(start).Round(time.Second))
	finish(nil)
}

// follow streamt den (ggf. noch wachsenden) Download an einen Client.
func (d *hfDownload) follow(ctx context.Context, w http.ResponseWriter) error {
	f, err := os.Open(d.part)
	if err != nil {
		// Schon fertig und umbenannt?
		if f, err = os.Open(d.final); err != nil {
			return err
		}
	}
	defer f.Close()
	flusher, _ := w.(http.Flusher)
	buf := make([]byte, 1<<20)
	var off int64
	for {
		d.mu.Lock()
		written, done, derr, notify := d.written, d.done, d.err, d.notify
		d.mu.Unlock()
		for off < written {
			n, err := f.ReadAt(buf[:min(int64(len(buf)), written-off)], off)
			if n > 0 {
				if _, werr := w.Write(buf[:n]); werr != nil {
					return werr
				}
				off += int64(n)
			}
			if err != nil && !errors.Is(err, io.EOF) {
				return err
			}
		}
		if flusher != nil {
			flusher.Flush()
		}
		if done {
			return derr
		}
		select {
		case <-notify:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// passThrough: ohne Puffer-Verzeichnis einfach durchreichen.
func (p *hfProxy) passThrough(w http.ResponseWriter, r *http.Request, upstream string) {
	req, _ := http.NewRequestWithContext(r.Context(), http.MethodGet, upstream, nil)
	req.Header.Set("User-Agent", "ohrwurm-relay/"+version)
	resp, err := p.client.Do(req)
	if err != nil {
		http.Error(w, "Upstream nicht erreichbar", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		http.Error(w, http.StatusText(resp.StatusCode), resp.StatusCode)
		return
	}
	w.Header().Set("Content-Type", contentType(upstream))
	if resp.ContentLength >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(resp.ContentLength, 10))
	}
	_, _ = io.Copy(w, resp.Body)
}

// reserve: so viel Platz bleibt auf der Platte immer frei.
func (p *hfProxy) reserve() int64 { return p.minFree }

// makeRoom sorgt dafür, dass need Bytes in den Puffer passen, ohne die Reserve
// anzutasten – notfalls durch Löschen der am längsten ungenutzten Dateien.
func (p *hfProxy) makeRoom(need int64) bool {
	if need < 0 {
		need = 0 // unbekannt: wird beim Schreiben überwacht
	}
	// Gleichzeitig laufende Downloads brauchen ihren Rest ebenfalls noch.
	p.mu.Lock()
	for _, d := range p.items {
		d.mu.Lock()
		if d.size > d.written {
			need += d.size - d.written
		}
		d.mu.Unlock()
	}
	p.mu.Unlock()
	if p.max > 0 && need > p.max {
		return false
	}
	p.sweepFor(time.Now(), need)
	free, _ := diskSpace(p.dir)
	return free < 0 || free-need >= p.reserve()
}

// janitor räumt den Puffer auf: abgelaufene und (bei Platzmangel) älteste Dateien.
func (p *hfProxy) janitor() {
	for {
		p.sweep(time.Now())
		time.Sleep(5 * time.Minute)
	}
}

func (p *hfProxy) sweep(now time.Time) { p.sweepFor(now, 0) }

// sweepFor löscht Abgelaufenes und – älteste zuerst – so lange, bis der Cache
// unter OHRWURM_HF_CACHE_MAX liegt und need Bytes frei sind, ohne die Reserve zu berühren.
func (p *hfProxy) sweepFor(now time.Time, need int64) {
	type entry struct {
		path string
		size int64
		used time.Time
	}
	var files []entry
	var total int64
	_ = filepath.WalkDir(p.dir, func(path string, de fs.DirEntry, err error) error {
		if err != nil || de.IsDir() {
			return nil
		}
		info, err := de.Info()
		if err != nil {
			return nil
		}
		if strings.Contains(de.Name(), ".part-") {
			// Liegengebliebene Teil-Downloads (z. B. nach Neustart) nach einer Weile löschen.
			p.mu.Lock()
			busy := false
			for _, d := range p.items {
				busy = busy || d.part == path
			}
			p.mu.Unlock()
			if !busy && now.Sub(info.ModTime()) > time.Hour {
				_ = os.Remove(path)
			}
			return nil
		}
		files = append(files, entry{path, info.Size(), info.ModTime()})
		total += info.Size()
		return nil
	})
	sort.Slice(files, func(i, j int) bool { return files[i].used.Before(files[j].used) })
	free, _ := diskSpace(p.dir)
	reserve := p.reserve()
	for _, f := range files {
		tooBig := p.max > 0 && total+need > p.max
		tooFull := free >= 0 && free-need < reserve
		if now.Sub(f.used) > p.ttl || tooBig || tooFull {
			if os.Remove(f.path) == nil {
				total -= f.size
				if free >= 0 {
					free += f.size
				}
				p.log.Info("Modell-Puffer aufgeräumt", "file", f.path, "grund", map[bool]string{true: "Platz", false: "TTL"}[tooBig || tooFull])
			}
		}
	}
}

func contentType(name string) string {
	switch {
	case strings.HasSuffix(name, ".json"):
		return "application/json"
	case strings.HasSuffix(name, ".txt"), strings.HasSuffix(name, ".jinja"):
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}
