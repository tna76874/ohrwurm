<p align="center"><img src="client/public/favicon.svg" width="96" alt="Ohrwurm-Logo"></p>

<h1 align="center">Ohrwurm</h1>
<p align="center"><strong>Jedes Wort bleibt hängen.</strong><br>Gemeinsames Gesprächsprotokoll: Alle im Raum schreiben mit, alle sehen alles, alle dürfen korrigieren.</p>

- **Kein Ton verlässt das Gerät.** Whisper läuft im Browser (WebGPU oder WASM), geteilt wird nur der erkannte Text.
- **Client-Client-Mesh statt Host.** Jedes Gerät hält eine vollständige Kopie des Protokolls und gleicht sie mit allen anderen ab. Fällt ein Gerät aus, auch das, das die Sitzung gestartet hat, läuft alles weiter.
- **Schwarmintelligenz.** Alle können Text korrigieren, Beiträge einer anderen Person zuordnen, Stellen ⚑ markieren, ausblenden und Tagesordnungspunkte setzen. Jede Änderung ist signiert und nachvollziehbar.
- **Schwarm-KI.** Ein kleines Sprachmodell läuft direkt im Browser, wie Whisper. Alle Geräte, die mitrechnen (z. B. die Tablets im Raum, auch solche, die gerade nicht aufnehmen), prüfen das Protokoll gemeinsam auf Erkennungsfehler und fassen es schrittweise zusammen. Die Arbeit verteilt sich nach Auslastung. Ist ein stärkeres Modell im Netz, bessert es schwächere Ergebnisse nach.
- **Eigener KI-Helfer.** Jede:r kann ein lokales LLM oder einen Firmen-Endpunkt (OpenAI-kompatibel) auf das Protokoll ansetzen, um es zusammenzufassen oder Korrekturen vorschlagen zu lassen. Die Ergebnisse bleiben privat, bis man sie teilt.
- **Raumplan per „Wo bin ich?“.** Die Geräte messen sich per fast unhörbarem Ton gegenseitig ein. Danach ordnet ein Klick auf die Person einen Beitrag zu.
- **PDF auf Knopfdruck.** Das Protokoll wird direkt im Browser als PDF erzeugt (jsPDF), zusätzlich gibt es Markdown und das signierte Rohdaten-JSON.
- **Für alle gemacht.** Große Knöpfe, einfache Sprache, eine Drei-Schritte-Anleitung. Die Technik steckt in aufklappbaren Bereichen.
- **Der Server ist nur Briefträger.** Er sieht ausschließlich Chiffrat und speichert nichts.

```
   Gerät A ─┐                                    ┌─ Gerät C
 (Laptop)   │   verschlüsselte, signierte Ops    │  (Handy)
            ├──────────►  Relay (Go)  ◄──────────┤
   Gerät B ─┘   live an alle + gezielter Abgleich └─ Gerät D …
  (Tisch)       "want/ops" von Gerät zu Gerät
  Jedes Gerät: Mikro → Whisper → signierte Op → IndexedDB (vollständige Kopie)
```

## So sieht’s aus

| Gemeinsame Sitzung am Laptop | Auf dem Handy |
|---|---|
| <img src="docs/screenshots/sitzung.png" alt="Sitzung mit gemeinsamem Protokoll, Mikro und KI-Helfer" width="560"> | <img src="docs/screenshots/handy-start.png" alt="Handy: Drei-Schritte-Anleitung und großer Sprechknopf" width="200"> <img src="docs/screenshots/handy-protokoll.png" alt="Handy: korrigiertes Protokoll mit Markierung" width="200"> |

| Start | Einladen per QR-Code |
|---|---|
| <img src="docs/screenshots/start.png" alt="Startseite" width="420"> | <img src="docs/screenshots/einladen.png" alt="Einladung mit QR-Code und Sicherheitscode" width="420"> |

Beispiel-Export: [docs/beispiel-protokoll.pdf](docs/beispiel-protokoll.pdf). Er wird direkt im Browser mit jsPDF erzeugt.

Die Bilder stammen aus dem automatischen Browser-Test (`make e2e-lan && make docs`) und lassen sich so jederzeit aktualisieren.

## Raumplan: „Wo bin ich?“

So erfährt man in großen Runden, wer wo sitzt, ohne QR-Codes auf den Tischen:

1. Wer tippt, gibt eine **Stimme** ab. Sobald **4 Geräte** innerhalb von 5 Minuten getippt haben, startet das Einmessen **für alle**. Für kleine Runden gibt es „Sofort für alle starten“.
2. Wer abgestimmt hat, ist automatisch dabei. Alle anderen sehen 15 Sekunden lang einen großen „Mitmachen“-Knopf. Das Mikrofon geht nur nach einem Tipp auf dem eigenen Gerät an.
3. Während der Messung erscheint auf allen Bildschirmen **Wurmi**. Er kriecht zu seinem Apfel und kommt genau dann an, wenn die Messung vorbei ist („Pssst, bitte ganz leise sein …“).
4. Jedes Gerät sendet zweimal einen 40-ms-Chirp (17,5–20,5 kHz) und nimmt dabei ungefiltert auf. Lokal sucht es mit einem Matched Filter nach den Chirps der anderen und teilt **nur die gefundenen Sample-Positionen**, nie Ton.
5. Alle Geräte berechnen daraus deterministisch dieselbe Karte:
   - Abstände nach dem Zwei-Wege-Verfahren („BeepBeep“). Dafür braucht es keine gemeinsame Uhr, und die Audio-Latenzen kürzen sich heraus.
   - Die zweite Runde läuft in umgekehrter Reihenfolge. Damit lassen sich abweichende Audio-Takte je Paar exakt herausrechnen.
   - Die Positionen entstehen per MDS-MAP und Stress-Minimierung mit Ausreißerfilter. Das Gerät, das zuerst getippt hat (meist der Bildschirm vorne), liegt oben.
6. Bei 100 Geräten dauert die Messung etwa 45 s, weil zwei Chirp-Codes parallel senden.

Auf der Karte lassen sich Plätze von allen verschieben, drehen und spiegeln. Wer nicht gemessen wurde, platziert sich von Hand. 📍 an einem Beitrag und ein Tipp auf die Person ordnen den Beitrag zu.

**Grenzen:** Hohe Frequenzen aus Handy-Lautsprechern reichen typischerweise nur 5–8 m weit. Für die Gesamtkarte braucht es deshalb viele Geräte im Raum. Verdeckte Handys (Tasche, hinter dem Laptop) liefern nichts. Auf iOS muss oft noch einmal „Mitmachen“ getippt werden. Die Simulation in `client/src/locate/sim.test.ts` erreicht ca. 2 cm Abstandsfehler. Wie gut es mit echter Hardware klappt, zeigt erst ein Test im Raum.

## Spracherkennung: Modell passend zum Gerät

Whisper läuft auf jedem Gerät im Browser. Unter „Erkennungsmodell“ steht standardmäßig **automatisch**. Es wird das genaueste Modell gewählt, das der Server anbietet und das Gerät flüssig schafft:

| Gerät | Modell | Genauigkeit |
|---|---|---|
| Rechner mit WebGPU (fp16) und ≥ 8 GB | `whisper-large-v3-turbo` (≈ 1,6 GB, nur wenn auf dem Server) | Encoder und Decoder fp16 |
| sonstige Rechner (WebGPU oder ≥ 8 Kerne) | `whisper-small` | WebGPU: Encoder fp32, Decoder fp16 (ohne fp16-GPU 4 Bit). WASM: 8 Bit |
| Tablets, Handys, schwache Rechner | `whisper-base` | wie oben |

Mit WebGPU rechnet der Decoder in fp16 statt wie früher mit 4 Bit. Das ist genauer, und 8 Bit wäre auf WebGPU großteils auf die CPU ausgewichen. Fehlt die fp16-Datei auf dem Server (ältere Installation), lädt das Gerät automatisch die 4-Bit-Variante. large-v3-turbo laden: `make models MODELS="onnx-community/whisper-large-v3-turbo"`, im Deploy über `WHISPER_MODELS`.

## Schwarm-KI: alle Geräte rechnen mit

> **Experimentell, standardmäßig aus.** Einschalten mit `OHRWURM_SWARM=on`. Ist sie aus, zeigt der Client weder Panel noch Vorschläge oder Live-Zusammenfassung. Der Relay bietet dann auch keinen Modell-Proxy (`/hf/`) an, und die CSP gibt Hugging Face nicht frei.
>
> **Grund:** Messungen mit echten Transkripten. Modelle, die im Browser laufen (bis 1,5 Mrd. Parameter), korrigieren Hörfehler meist falsch. Unter 1 Mrd. erfinden sie beim Zusammenfassen Fakten. Deshalb übernehmen Geräte Prüfaufgaben erst ab 1,5 Mrd. und Zusammenfassungen ab 1 Mrd. Parametern (`MIN_Q` in `client/src/swarm/tasks.ts`). Unbrauchbare Ergebnisse werden nicht angezeigt.

Wer unter „🧠 Schwarm-KI“ auf **„Dieses Gerät rechnet mit“** tippt, lädt einmalig ein Textmodell (je nach Gerät 0,3–1,6 GB, danach im Browser-Cache). Ab dann arbeitet das Gerät im Hintergrund mit. Es läuft alles im Browser über transformers.js: WebGPU mit q4f16-Gewichten, sonst WASM mit q8/int8. Wie bei Whisper verlässt kein Text das Gerät, nur die Ergebnisse gehen als signierte Ops ins gemeinsame Protokoll.

**Welche Aufgaben es gibt.** Alle Geräte leiten sie deterministisch aus demselben Protokoll ab. Es gibt keinen Koordinator.

| Stufe | Wann | Ergebnis |
|---|---|---|
| Prüfen | je Minute, höchstens 12 Zeilen, sobald das Zeitfenster zu ist | Korrekturvorschläge für offensichtliche Erkennungsfehler direkt an der Zeile (✔ übernehmen / ✕ verwerfen, für alle) |
| Notizen | je 5 Minuten und Tagesordnungspunkt, sobald dessen Zeilen geprüft sind | Stichpunkte |
| TOP-Zusammenfassung | sobald neue Notizen da sind, auch während der TOP läuft | Stichpunkte je TOP |
| Gesamtzusammenfassung | wenn sonst nichts offen ist | „Live-Zusammenfassung“ oben bei den Zusammenfassungen, auch in PDF und Markdown |

Jede Aufgabe hat eine Version (Hash der Eingaben). Wird Text korrigiert, entstehen neue Notizen und Zusammenfassungen, alles andere bleibt. Zeilen, die ein Mensch korrigiert hat, gelten als geprüft. Kleine Modelle formulieren gern um. Deshalb übernimmt Ohrwurm nur Änderungen mit kleiner Editierdistanz, alles andere wird verworfen. Mit „Korrekturen automatisch übernehmen“ (gilt für alle) werden Vorschläge direkt eingetragen, sichtbar als 🪄 mit Historie.

**Wie verteilt wird.**
- Jedes mitrechnende Gerät meldet sich alle 5 s flüchtig (Heartbeat, nicht im Log) mit Modell, Modellstärke, gemessenem Tempo (Tokens/s) und ob es gerade aufnimmt.
- Alle berechnen daraus denselben Plan: Die wichtigste offene Aufgabe geht an das leistungsfähigste freie Gerät, die nächste an das zweitbeste usw. Geräte, die aufnehmen, zählen nur mit 35 % ihrer Leistung, denn die Spracherkennung hat Vorrang.
- Wer rechnet, meldet einen Claim. Greifen zwei Geräte dieselbe Aufgabe, gewinnt der frühere Claim, und der andere bricht ab.
- Bleibt eine Aufgabe 20 s liegen, weil ein Gerät weg ist oder eine abweichende Sicht hat, darf jedes freie Gerät sie übernehmen.

**Woher die Modelle kommen** (`OHRWURM_LLM_SOURCES`, die erste Quelle ist der Standard; je Gerät unter „⚙️ Modell“ umstellbar):

| Quelle | Weg | Wann sinnvoll |
|---|---|---|
| `hf` (Standard) | Browser lädt direkt von Hugging Face. Die CSP erlaubt dafür nur `huggingface.co` und dessen CDN. | Geräte haben Internet, auf dem Host ist wenig Platz |
| `relay` | Browser lädt über den Relay unter `/hf/…`, der Relay holt die Datei von Hugging Face | Geräte ohne eigenen Internetzugang oder viele Geräte gleichzeitig |
| `local` | Browser lädt aus `./models` (`make models MODELS="onnx-community/Qwen2.5-0.5B-Instruct"`) | ganz ohne Internet |

Scheitert das direkte Laden von Hugging Face, lädt das Gerät automatisch über den Relay weiter, sofern `relay` erlaubt ist. Gründe können eine Firewall oder eine Bot-Prüfung von Hugging Face sein, wie sie z. B. Headless-Browser bekommen.

**Download über den Relay.**
- **Gemeinsamer Puffer:** Laden mehrere Geräte im selben Zeitfenster dieselbe Datei, holt der Relay sie nur **einmal**. Alle lesen gleichzeitig aus der wachsenden Pufferdatei mit, auch wer erst mitten im Download dazukommt.
- **Aufbewahrung:** Fertige Dateien bleiben `OHRWURM_HF_CACHE_TTL` (6 h) ab der letzten Nutzung liegen. Der Puffer wächst höchstens auf `OHRWURM_HF_CACHE_MAX` (20 GB).
- **Platz auf dem Host:** Es bleiben **immer mindestens `OHRWURM_HF_CACHE_MIN_FREE` (500 MB) frei**. Wird es knapp, löscht der Relay die am längsten ungenutzten Modelle. Reicht es dann immer noch nicht, wird die Datei ohne Puffer nur durchgereicht. Während des Downloads misst der Relay laufend nach.
- **Ablageort:** `OHRWURM_HF_CACHE_DIR` (Standard `/cache`, im Compose als Volume `hf-cache`).
- **Freigegebene Modelle:** nur die aus `OHRWURM_HF_MODELS` (Standard: der Katalog unten). Es werden nur Modell- und Tokenizer-Dateien vom Zweig `main` geholt.

**Kein offener Proxy.** `/hf/…` und auch `/models/…` (Whisper) liefern nur an angemeldete Geräte. Der Client tauscht sein ID-Token, das der Relay auch beim WebSocket-Login prüft, per `POST /api/ticket` gegen ein HMAC-signiertes Download-Ticket:
- Gültigkeit 24 h.
- Abgelegt als `HttpOnly`-, `Secure`- und `SameSite=Strict`-Cookie, das die Web Worker automatisch mitschicken.
- Ohne Ticket gibt es `401`.
- Der Schlüssel entsteht bei jedem Relay-Start neu.

**Katalog und Wahl je Gerät.** Automatisch gewählt wird das größte Modell, das zum Gerät passt. Bei gleicher Größe gewinnt der kleinere Download:

| Modell | Parameter | WebGPU (q4f16) | WASM | Stärke | automatisch für |
|---|---|---|---|---|---|
| SmolLM2‑360M‑Instruct | 0,36 Mrd. | 273 MB | 365 MB (q8) | 4 | – (Deutsch mäßig, nur von Hand) |
| Qwen2.5‑0.5B‑Instruct | 0,5 Mrd. | 483 MB | 512 MB (q8) | 5 | – |
| Qwen3‑0.6B (Denkmodus aus) | 0,6 Mrd. | 570 MB | 618 MB (q8) | 6 | Tablets/Handys ohne WebGPU |
| gemma‑3‑1b‑it | 1 Mrd. | 763 MB | 1,0 GB (int8) | 10 | Tablets mit WebGPU, Rechner ohne WebGPU (≥ 8 Kerne/8 GB) |
| Llama‑3.2‑1B‑Instruct | 1 Mrd. | 1,09 GB | 1,24 GB (q8) | 10 | – |
| Qwen2.5‑1.5B‑Instruct | 1,5 Mrd. | 1,22 GB | 1,58 GB (q8) | 15 | Rechner mit WebGPU (fp16) und ≥ 8 GB |

Unter „⚙️ Modell für dieses Gerät“ lassen sich Quelle, Modell und WebGPU/WASM von Hand wählen. Zu große Modelle sind dort markiert.

**Qualität und Nachbessern.** Jedes Ergebnis trägt eine geschätzte Qualität:
- **Modellstärke:** 10 je Mrd. Parameter.
- **Plausibilität der Antwort:** Hat das Modell alle Zeilen im Format zurückgegeben? Hat die Zusammenfassung Stichpunkte und Überschriften?
- **Anzeige:** als ★.

Nachbessern darf nur ein **echt stärkeres** Modell, dessen Stärke mindestens das 1,5-Fache der geschätzten Qualität des vorhandenen Ergebnisses beträgt. Ein gleich starkes Modell wiederholt also nie seine eigenen schwachen Antworten. Eine schwache Antwort von Qwen2.5‑0.5B (Format verfehlt) bessert schon Qwen3‑0.6B nach, eine gute erst ein Modell mit 1 Mrd. Parametern. Nachbessern hat die niedrigste Priorität. Pro Zeile gilt immer das hochwertigste Prüfergebnis. Gegen Wiederholungsschleifen kleiner Modelle helfen beim Zusammenfassen eine Wiederholungsstrafe, das Entfernen doppelter Sätze und eine niedrigere Qualitätsschätzung, damit ein stärkeres Modell nachbessert.

**Grenzen.**
- Modelle mit 0,5 Mrd. Parametern finden Tippfehler und offensichtliche Hörfehler, verstehen aber wenig Kontext.
- Zusammenfassungen kleiner Modelle sind Rohfassungen.
- Auf iPads braucht ein Tab mit Whisper und Textmodell zusammen viel Speicher. Tablets, die nicht aufnehmen, sind deshalb ideale Rechenknechte.

## Schnellstart

Voraussetzung auf dem Host: **Docker** (inkl. `docker compose`) und `make`. Alles andere läuft in Containern.

```sh
make models     # Whisper-Modelle (base, small) nach ./models laden, einmalig
make run        # bauen und mit Dev-Anmeldung starten → https://localhost:8443
make run-oidc   # stattdessen mit Dex als OIDC-Provider (anna@example.com / password)
make stop
```

Das Dev-Zertifikat ist selbstsigniert und muss im Browser einmal akzeptiert werden. HTTPS ist Pflicht, weil Browser das Mikrofon nur in sicheren Kontexten freigeben.

### Test im lokalen Netz mit Dex und Dummy-Konten

```sh
make run-lan                          # LAN-IP wird automatisch ermittelt
make run-lan LAN_HOST=192.168.1.20    # oder explizit (IP oder Hostname)
make stop-lan
```

Caddy terminiert TLS und stellt Relay und Dex unter **einem** Origin bereit: `https://<LAN_HOST>:8443`, Dex unter `/dex`. Deshalb muss jedes Gerät das selbstsignierte Zertifikat nur einmal akzeptieren. Danach funktionieren Mikrofon, Anmeldung und WebSocket.

| Konto | Passwort |
|---|---|
| `moderation@example.com`, `anna@…`, `ben@…`, `clara@…`, `david@…`, `emma@…`, `tisch1@…`, `tisch2@example.com` | `password` |

Ein typischer Testablauf:
1. Am Laptop als `moderation@example.com` anmelden und eine Sitzung starten.
2. Den QR-Code mit den Handys scannen und dort mit anderen Konten anmelden.
3. Auf den Handys „Antippen und sprechen“ nutzen. Der Text erscheint bei allen, und alle können korrigieren.
4. Zum Testen der Ausfallsicherheit: den Laptop schließen. Die Handys arbeiten weiter, und ein neu beitretendes Gerät bekommt alles von ihnen.

Hinweise:
- **Firewall:** Port 8443 muss im LAN erreichbar sein.
- **Ollama auf dem eigenen Laptop:** Ollama mit `OLLAMA_ORIGINS=https://<LAN_HOST>:8443` starten.
- **Zertifikat:** Ändert sich die LAN-IP, erzeugt `make run-lan` das Zertifikat automatisch neu.

### Automatischer Browser-Test

```sh
make run && make e2e      # drei Chromium-Geräte, Fake-Mikrofon, Ausfall eines Geräts, PDF-Export
make run-lan && make e2e-lan   # dasselbe inkl. Dex-Login; Screenshots und PDF landen in e2e/out/
```

## Make-Ziele

| Ziel | Zweck |
|---|---|
| `make bootstrap` | Lockfiles (`package-lock.json`, `go.sum`) im Container erzeugen. Nur nach Änderungen an Abhängigkeiten, Ergebnis committen |
| `make check` | TypeScript-Typprüfung, `go vet` und `go test` |
| `make image` | Laufzeit-Image `ohrwurm:dev` (scratch, statisches Binary mit eingebettetem Client) |
| `make build` | `check` und `image` |
| `make dist` | Statisches Binary nach `dist/ohrwurm-relay` |
| `make models` | Modelle laden: Whisper und Textmodell für die Schwarm-KI (`MODELS="onnx-community/whisper-small …"`) |
| `make certs` | Dev-Zertifikat (`SAN=…`) |
| `make run` / `run-oidc` / `stop` / `logs` | Betrieb über `compose.yaml` |
| `make run-lan` / `stop-lan` / `logs-lan` | LAN-Test mit Dex und Caddy (`compose.lan.yaml`) |
| `make e2e` / `e2e-lan` | Browser-Test mit drei Geräten (lokal bzw. im LAN mit Dex) |
| `make e2e-swarm` | Browser-Test der Schwarm-KI: drei Geräte, Textmodell im Browser, Verteilung der Aufgaben |
| `make docs` | Screenshots und Beispiel-PDF aus dem letzten E2E-Lauf nach `docs/` übernehmen |

Die Pipeline ist komplett im [Dockerfile](Dockerfile) definiert: `client-deps → client-check/client-build → relay-deps → relay-test/relay-build → runtime`.

Das Ergebnis ist **ein einziges statisches Binary**: Der gebaute Client wird per `go:embed` eingebettet. Das Image (`FROM scratch`) enthält nur dieses Binary und die CA-Zertifikate. Die Whisper-Modelle sind bewusst nicht enthalten, weil sie mehrere hundert MB groß sind. Sie werden als Volume nach `/models` eingebunden.

### GitHub Actions

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) nutzt dieselben Dockerfile-Stufen wie `make`:

- **Pull Request:** prüfen (`client-check`, `relay-test`) und das Image bauen, ohne es zu veröffentlichen.
- **Push auf `main`:** zusätzlich das Image nach `ghcr.io/tna76874/ohrwurm:main` und `:latest` pushen, für amd64 und arm64.
- **Tag `v1.2.3`:** Image mit den Tags `1.2.3` und `1.2` sowie ein GitHub-Release mit den Binaries `ohrwurm-relay-linux-{amd64,arm64}` und `SHA256SUMS`.

## Konfiguration (Relay)

| Variable | Standard | Bedeutung |
|---|---|---|
| `OHRWURM_ADDR` | `:8443` | Listen-Adresse |
| `OHRWURM_TLS_CERT` / `OHRWURM_TLS_KEY` | – | TLS. Ohne diese Variablen läuft HTTP (dann nur hinter TLS-Proxy oder auf localhost sinnvoll) |
| `OHRWURM_AUTH` | `oidc` | `oidc` oder `dev` (nur Tests: freie Namenswahl) |
| `OHRWURM_OIDC_ISSUER` | – | Issuer-URL, so wie der Browser sie sieht |
| `OHRWURM_OIDC_INTERNAL_URL` | – | optional: Adresse, unter der der Relay den IdP erreicht (z. B. im Docker-Netz) |
| `OHRWURM_OIDC_CLIENT_ID` | – | öffentlicher Client mit PKCE, Redirect-URI `https://<host>/` |
| `OHRWURM_OIDC_SCOPES` | `openid profile email` | bei Dex `offline_access` ergänzen, damit Refresh-Tokens ausgegeben werden |
| `OHRWURM_LLM_ORIGINS` | Ollama (`:11434`) und LM Studio (`:1234`) auf `localhost`/`127.0.0.1` | Origins, die der Browser für KI-Aufrufe nutzen darf. Wird als CSP `connect-src` erzwungen. Mit `make run-lan OHRWURM_LLM_ORIGINS="…"` überschreibbar |
| `OHRWURM_MODELS_DIR` | `/models` | Verzeichnis mit `<org>/<modell>/…` (nur für angemeldete Geräte erreichbar) |
| `OHRWURM_SWARM` | `off` | Schwarm-KI (Textmodelle im Browser) einschalten: `on`. Experimentell |
| `OHRWURM_LLM_SOURCES` | `hf relay local` | Woher die Browser Textmodelle der Schwarm-KI laden dürfen, die erste Quelle ist der Standard |
| `OHRWURM_HF_BASE` | `https://huggingface.co` | Hugging Face oder ein Spiegel |
| `OHRWURM_HF_MODELS` | Katalog (6 Modelle) | Freigegebene Repos für `hf`/`relay` |
| `OHRWURM_HF_CACHE_DIR` | `/cache` | Gemeinsamer Download-Puffer des Relays |
| `OHRWURM_HF_CACHE_TTL` | `6h` | So lange bleibt eine Datei nach der letzten Nutzung im Puffer |
| `OHRWURM_HF_CACHE_MAX` | `20GB` | Höchstgröße des Puffers |
| `OHRWURM_HF_CACHE_MIN_FREE` | `500MB` | So viel bleibt auf der Platte immer frei. Notfalls wird der Puffer kleiner oder es wird nur durchgereicht |
| `OHRWURM_SESSION_TTL` | `24h` | Sessions ohne Aktivität werden danach verworfen |

**Authentik (Produktion):** Lege einen OAuth2/OpenID-Provider mit dem Client-Typ *public* an, Redirect-URI `https://<host>/`. Dann setzt du:
- `OHRWURM_OIDC_ISSUER=https://auth.example.org/application/o/<slug>/`
- `OHRWURM_OIDC_CLIENT_ID=<client-id>`
- `OHRWURM_OIDC_SCOPES="openid profile email offline_access"`

**Produktivbetrieb hinter Traefik mit externem IdP (Authentik, Keycloak, Entra ID):** siehe [deploy/traefik/](deploy/traefik/README.md). Dort liegen eine Compose-Datei mit allen Labels, eine `.env.example` und eine Anleitung.

**Lokales KI-Modell:**
- **LM Studio:** Im Server-Tab den Server starten und **„Enable CORS“** einschalten. Im KI-Helfer `localhost:1234` eintragen, `/v1` wird automatisch ergänzt.
- **Ollama:** mit `OLLAMA_ORIGINS=https://<ohrwurm-host>` starten und `localhost:11434` eintragen.
- **Chrome** fragt beim ersten Zugriff auf `localhost` ggf. nach der Berechtigung für lokale Geräte. Diese bitte erlauben.
- **Endpunkt im Firmennetz:** Der Endpunkt muss HTTPS sprechen (sonst blockiert der Browser Mixed Content) und in `OHRWURM_LLM_ORIGINS` stehen.

## Wie das Mesh funktioniert

- **Op-Log.** Alles ist eine signierte Operation (Op):
  - Beitrag
  - Textkorrektur
  - Sprecherzuordnung
  - Markierung
  - Ausblenden
  - Tagesordnungspunkt
  - Titel
  - Pause
  - geteilte Zusammenfassung

  Jede Op trägt Autor, Sequenznummer und Lamport-Uhr. Alle Geräte berechnen daraus deterministisch dieselbe Ansicht. Bei gleichzeitigen Änderungen gewinnt die spätere (Last-Writer-Wins), und die Historie bleibt erhalten.
- **Abgleich.**
  - Neue Ops gehen live an alle.
  - Beim (Wieder-)Beitritt sendet ein Gerät seinen Stand (`hello`). Wer mehr hat, antwortet mit seinem Stand. Fehlendes wird gezielt per `want` bei einem Gerät angefordert, das es hat, bevorzugt beim Autor selbst.
  - Ein periodischer Abgleich und die Erkennung von Lücken fangen Verluste ab.
- **Robustheit.**
  - Jedes Gerät speichert die vollständige Kopie in IndexedDB.
  - Startet der Relay neu, legt der erste wiederkehrende Client die Sitzung neu an. Die Session-ID wählen die Clients selbst, und die Geräte synchronisieren sich gegenseitig.
  - Die Anzeige „Alles gespeichert & gesichert“ erscheint, sobald mindestens ein anderes Gerät nachweislich alles hat.

## Sicherheitsmodell

1. **Gruppenschlüssel.**
   - Der Einladungslink bzw. QR-Code enthält im URL-Fragment die Session-ID und einen zufälligen AES-256-GCM-Schlüssel. Das Fragment wird nie an den Server gesendet.
   - Die App entfernt den Schlüssel nach dem Öffnen aus der Adresszeile.
   - Alle Geräte zeigen denselben Sicherheitscode.
   - Wer den Link hat, ist dabei. Also nur im Raum zeigen.
2. **Signaturen.**
   - Jedes Gerät hat ein eigenes ECDSA-P-256-Schlüsselpaar. Der private Schlüssel ist nicht exportierbar.
   - Die Peer-ID ist der Hash des öffentlichen Schlüssels.
   - Ops ohne gültige Signatur werden verworfen. Keiner kann Beiträge oder Korrekturen im Namen anderer erzeugen, auch nicht beim Weiterleiten durch Dritte.
3. **Identität.**
   - Der Relay prüft das OIDC-ID-Token und bindet die Peer-ID an die angemeldete Person.
   - Die Geräte merken sich die erste Bestätigung je Peer und warnen bei Widersprüchen.
   - ID-Tokens werden bewusst *nicht* an andere Geräte verteilt, weil das Bearer-Tokens wären.
4. **Relay-Härtung.**
   - Es werden nur Text-Frames angenommen. Binärframes, also z. B. Audio, führen zum Verbindungsabbruch.
   - `data` muss base64url sein.
   - Rate-Limit und Größenlimits greifen.
   - Peer-IDs sind an die angemeldete Person gebunden.
   - Die CSP erlaubt Verbindungen nur zum eigenen Server, zum IdP und zu den freigegebenen LLM-Origins.

**Was der Relay sieht:**
- wer wann einer Session beitritt (Name aus OIDC),
- Zeitpunkt und Größe verschlüsselter Nachrichten.

Inhalte sieht er nicht, und er speichert nichts.

## Grenzen

- Qualität der Spracherkennung: Whisper base und small sind auf Deutsch brauchbar, aber nicht perfekt. Deutlich besser ist `whisper-large-v3-turbo`, das aber nur auf Rechnern mit Grafikkarte läuft. Tablets und Handys schaffen `base`. Viel bringt auch ein Mikrofon nah an den Sprechenden.
- Überlappende Sprache wird nicht getrennt. Bei Tischgeräten wählt man die sprechende Person per Namensfeld oder ordnet sie hinterher zu.
- Textkorrekturen ersetzen den ganzen Beitrag. Bearbeiten zwei Personen gleichzeitig denselben Beitrag, gewinnt die spätere Änderung, die frühere bleibt in der Historie.
- Der Gruppenschlüssel wird nicht rotiert. Wer einmal dabei war, kann die Sitzung weiter lesen.
- Abstimmungen sind noch nicht umgesetzt.

## Projektstruktur

```
relay/    Go: OIDC-Prüfung, Zero-Knowledge-WebSocket-Verteiler, statische Auslieferung
client/   TypeScript/Vite, ohne UI-Framework
  src/mesh.ts         Op-Log, Signaturen, Abgleich zwischen Geräten
  src/state.ts        Materialisierte Ansicht (LWW, Historie)
  src/session.ts      Gemeinsame Sitzung: Mikro, Protokoll, Bearbeiten, KI-Helfer, Export
  src/pdf.ts          PDF-Export (jsPDF)
  src/asr.worker.ts   Whisper über transformers.js
  public/worklet.js   Resampling und Sprachsegmentierung (AudioWorklet)
  src/logo.ts         Logo und Illustrationen
deploy/   Produktionsbeispiel: Traefik + externer IdP
dev/      Dex- und Caddy-Konfiguration für Tests
e2e/      Playwright-Test (drei Geräte, Ausfall, PDF)
```
