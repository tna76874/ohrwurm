// Schwarm-KI, Teil 3: Laufzeit auf jedem Gerät.
//
// - Heartbeat (flüchtig, alle 5 s): „Ich rechne mit Modell X (Stärke q), schaffe
//   ~N Tokens/s, nehme gerade auf / bin beschäftigt.“
// - Jedes Gerät leitet dieselben Aufgaben ab (tasks.ts) und rechnet denselben
//   Verteilungsplan. Es nimmt sich nur die ihm zugeteilte Aufgabe und meldet
//   das per Claim. Beanspruchen zwei dieselbe, gewinnt der frühere Claim.
// - Bleibt eine Aufgabe trotzdem liegen (abweichende Sicht, Gerät weg), darf
//   nach FALLBACK_MS jedes passende freie Gerät sie übernehmen.
// - Ergebnisse sind signierte Ops im gemeinsamen Log; Claims und Heartbeats nicht.
import type { Mesh } from '../mesh';
import { fixKey, type SessionView } from '../state';
import type { AiResultBody } from '../types';
import type { CatalogEntry, Source } from './catalog';
import { Engine } from './engine';
import { modelQ } from './models';
import { answerFactor, buildPrompt, cleanSummary, parseCheck } from './prompts';
import { assign, claimWins, DEFAULT_TIMING, deriveTasks, eligible, resultQ, type Task, type Timing, type WorkerInfo } from './tasks';

const CH = 'swarm';
const HB_MS = 5_000;
const TICK_MS = 2_000;
const ALIVE_MS = 16_000;
const FALLBACK_MS = 20_000;
const RETRY_MS = 30_000;

export interface Heartbeat {
  t: 'hb';
  /** Modell geladen und bereit. */
  on: boolean;
  phase: string;
  model: string;
  q: number;
  tps: number;
  dev: string;
  rec: boolean;
  /** ID der Aufgabe, an der das Gerät gerade rechnet. */
  busy: string | null;
  done: number;
}

interface Claim {
  peer: string;
  at: number;
  until: number;
  title: string;
}

type Msg = Heartbeat | { t: 'claim'; task: string; at: number; until: number; title: string } | { t: 'release'; task: string };

export interface Activity {
  at: number;
  text: string;
}

export interface SwarmDeps {
  mesh: () => Mesh | undefined;
  view: () => SessionView | undefined;
  now: () => number;
  recording: () => boolean;
  onChange: () => void;
}

const SETTINGS = 'ohrwurm.swarm';

interface Settings {
  on: boolean;
  /** 'auto' oder eine Modell-ID. */
  model: string;
  device: 'auto' | 'webgpu' | 'wasm';
  /** '' = Standard des Servers, sonst hf | relay | local. */
  source: '' | Source;
}

function loadSettings(): Settings {
  try {
    return { on: false, model: 'auto', device: 'auto', source: '', ...(JSON.parse(localStorage.getItem(SETTINGS) || '{}') as Partial<Settings>) };
  } catch {
    return { on: false, model: 'auto', device: 'auto', source: '' };
  }
}

/** Für Tests: kürzere Fenster per localStorage 'ohrwurm.swarm.timing'. */
function loadTiming(): Timing {
  try {
    return { ...DEFAULT_TIMING, ...(JSON.parse(localStorage.getItem('ohrwurm.swarm.timing') || '{}') as Partial<Timing>) };
  } catch {
    return DEFAULT_TIMING;
  }
}

export class Swarm {
  readonly engine = new Engine();
  settings = loadSettings();
  readonly timing = loadTiming();
  /** Heartbeats der anderen Geräte. */
  readonly peers = new Map<string, Heartbeat & { seen: number }>();
  readonly claims = new Map<string, Claim>();
  tasks: Task[] = [];
  activity: Activity[] = [];
  done = 0;
  current: { task: Task; at: number; abort: () => void } | null = null;

  private firstOpen = new Map<string, number>();
  private failed = new Map<string, number>();
  private timers: number[] = [];
  private offs: (() => void)[] = [];
  private attached?: Mesh;

  constructor(private deps: SwarmDeps) {
    this.offs.push(this.engine.onState(() => this.deps.onChange()));
  }

  /** Mit dem Mesh verbinden (einmal, sobald es existiert). */
  attach(mesh: Mesh) {
    if (this.attached) return;
    this.attached = mesh;
    this.offs.push(mesh.onEphemeral((from, ch, d) => ch === CH && this.onMsg(from, d as Msg)));
    this.timers.push(window.setInterval(() => this.heartbeat(), HB_MS));
    this.timers.push(window.setInterval(() => void this.tick(), TICK_MS));
    this.heartbeat();
  }

  dispose() {
    this.timers.forEach(clearInterval);
    this.offs.forEach((f) => f());
    this.current?.abort();
    this.engine.unload();
  }

  get me(): string {
    return this.deps.mesh()?.me ?? '';
  }

  get myQ(): number {
    return this.engine.ready && this.engine.state.model ? modelQ(this.engine.state.model) : 0;
  }

  saveSettings(p: Partial<Settings>) {
    Object.assign(this.settings, p);
    localStorage.setItem(SETTINGS, JSON.stringify(this.settings));
  }

  /** Mitrechnen ein-/ausschalten bzw. Modell laden. */
  apply(entry: CatalogEntry | undefined, source: Source, hfBase: string, fallback?: Source) {
    if (this.settings.on && entry) this.engine.load(entry, this.settings.device, source, hfBase, fallback);
    else {
      this.current?.abort();
      this.engine.unload();
    }
    this.heartbeat();
    this.deps.onChange();
  }

  private log(text: string) {
    this.activity.unshift({ at: this.deps.now(), text });
    this.activity.length = Math.min(this.activity.length, 8);
    this.deps.onChange();
  }

  private send(m: Msg) {
    this.deps.mesh()?.ephemeral(CH, m);
  }

  private heartbeat() {
    const s = this.engine.state;
    if (!this.settings.on && s.phase === 'idle') return; // Zuschauer melden sich nicht
    this.send({
      t: 'hb',
      on: this.engine.ready,
      phase: s.phase,
      model: s.model ?? '',
      q: this.myQ,
      tps: Math.round(s.tps * 10) / 10,
      dev: s.device ?? '',
      rec: this.deps.recording(),
      busy: this.current?.task.id ?? null,
      done: this.done,
    });
  }

  private onMsg(from: string, m: Msg) {
    if (!m || typeof m !== 'object') return;
    const now = this.deps.now();
    if (m.t === 'hb') {
      this.peers.set(from, { ...m, q: Number(m.q) || 0, tps: Number(m.tps) || 0, seen: now });
      this.deps.onChange();
    } else if (m.t === 'claim' && typeof m.task === 'string') {
      const c: Claim = { peer: from, at: Number(m.at) || now, until: Math.min(Number(m.until) || 0, now + 15 * 60_000), title: String(m.title ?? '').slice(0, 200) };
      const cur = this.claims.get(m.task);
      if (!cur || cur.until < now || claimWins(c, cur)) this.claims.set(m.task, c);
      // Zwei Geräte haben dieselbe Aufgabe gegriffen: der spätere Claim weicht.
      if (this.current?.task.id === m.task && claimWins(c, { peer: this.me, at: this.current.at })) {
        this.log(`„${this.current.task.title}“ einem anderen Gerät überlassen`);
        this.current.abort();
      }
    } else if (m.t === 'release' && typeof m.task === 'string') {
      if (this.claims.get(m.task)?.peer === from) this.claims.delete(m.task);
    }
  }

  /** Lebende Rechen-Geräte inkl. diesem (für Anzeige und Planung). */
  workers(): (WorkerInfo & { hb?: Heartbeat; self: boolean })[] {
    const mesh = this.deps.mesh();
    const now = this.deps.now();
    const out: (WorkerInfo & { hb?: Heartbeat; self: boolean })[] = [];
    if (this.engine.ready) {
      out.push({ peer: this.me, tps: this.engine.state.tps, q: this.myQ, rec: this.deps.recording(), busy: !!this.current, self: true });
    }
    for (const [peer, hb] of this.peers) {
      if (peer === this.me || now - hb.seen > ALIVE_MS || !hb.on) continue;
      if (mesh && mesh.presence.get(peer)?.online === false) continue;
      const claimed = [...this.claims.values()].some((c) => c.peer === peer && c.until > now);
      out.push({ peer, tps: hb.tps, q: hb.q, rec: hb.rec, busy: !!hb.busy || claimed, hb, self: false });
    }
    return out;
  }

  /** Geräte, die gerade ein Modell laden (für die Anzeige). */
  loadingPeers(): [string, Heartbeat][] {
    const now = this.deps.now();
    return [...this.peers].filter(([p, hb]) => p !== this.me && now - hb.seen <= ALIVE_MS && hb.phase === 'loading');
  }

  /** Aufgaben neu ableiten (auch ohne eigenes Modell – für die Übersicht). */
  refresh(): Task[] {
    const view = this.deps.view();
    if (!view) return (this.tasks = []);
    const bestQ = Math.max(0, ...this.workers().map((w) => w.q));
    this.tasks = deriveTasks(view, this.deps.now(), bestQ, this.timing);
    return this.tasks;
  }

  claimedBy(taskId: string): Claim | undefined {
    const c = this.claims.get(taskId);
    if (!c || c.until < this.deps.now()) return undefined;
    if (c.peer !== this.me && !this.workers().some((w) => w.peer === c.peer)) return undefined; // Gerät weg
    return c;
  }

  private async tick() {
    const tasks = this.refresh();
    const now = this.deps.now();
    const open = tasks.filter((t) => t.ready && !t.done && !this.claimedBy(t.id) && (this.failed.get(t.id) ?? 0) < now);
    const openIds = new Set(open.map((t) => t.id));
    for (const id of this.firstOpen.keys()) if (!openIds.has(id)) this.firstOpen.delete(id);
    for (const t of open) if (!this.firstOpen.has(t.id)) this.firstOpen.set(t.id, now);
    if (this.current || !this.engine.ready || !this.settings.on || !this.deps.mesh()?.joined) return;

    const plan = assign(open, this.workers());
    let task = open.find((t) => plan.get(t.id) === this.me);
    if (!task) {
      // Liegengebliebenes übernehmen, wenn das zugeteilte Gerät nicht reagiert.
      task = open
        .filter((t) => eligible(t, this.myQ) && now - (this.firstOpen.get(t.id) ?? now) > FALLBACK_MS)
        .sort((a, b) => a.prio - b.prio || a.t - b.t)[0];
    }
    if (task) await this.run(task);
  }

  private async run(task: Task) {
    const mesh = this.deps.mesh();
    const view = this.deps.view();
    if (!mesh || !view) return;
    const at = this.deps.now();
    const prompt = buildPrompt(task, { title: view.title, glossary: view.ai.glossary });
    const tps = Math.max(this.engine.state.tps, 1);
    const until = at + Math.round(((prompt.maxTokens + task.cost / 4) / tps) * 2000) + 60_000;
    const gen = this.engine.generate(prompt);
    this.current = { task, at, abort: gen.abort };
    this.claims.set(task.id, { peer: this.me, at, until, title: task.title });
    this.send({ t: 'claim', task: task.id, at, until, title: task.title });
    this.heartbeat();
    this.deps.onChange();
    try {
      const res = await gen.result;
      if (res.aborted) return;
      const model = this.engine.state.model ?? '';
      const q = Math.round(modelQ(model) * answerFactor(task, res.text) * 10) / 10;
      // Ist inzwischen ein mindestens gleich gutes Ergebnis da? Dann nicht doppelt ablegen.
      const latest = this.deps.view()?.ai.results.get(task.id);
      if (latest && latest.body.ver === task.ver && resultQ(latest) >= q && task.kind !== 'check') return;
      const body: AiResultBody = { type: 'ai', task: task.id, ver: task.ver, kind: task.kind, model, ms: Math.round(res.ms), q };
      if (task.kind === 'check') {
        body.segs = (task.lines ?? []).map((l) => l.id);
        body.fixes = parseCheck(task, res.text);
      } else {
        body.text = cleanSummary(res.text);
        if (!body.text) throw new Error('leere Antwort');
      }
      await mesh.create(body);
      this.done++;
      this.log(`${task.title}: ${task.kind === 'check' ? `${body.fixes?.length ?? 0} Korrekturen` : 'fertig'} (${(res.ms / 1000).toFixed(0)} s)`);
      if (task.kind === 'check' && body.fixes?.length) await this.autoApply(body);
    } catch (e) {
      this.failed.set(task.id, this.deps.now() + RETRY_MS);
      this.log(`${task.title}: Fehler – ${(e as Error).message}`);
    } finally {
      this.current = null;
      this.claims.delete(task.id);
      this.send({ t: 'release', task: task.id });
      this.heartbeat();
      this.deps.onChange();
    }
  }

  /** Ist „automatisch übernehmen“ für die Sitzung an, werden Korrekturen direkt eingetragen. */
  private async autoApply(body: AiResultBody) {
    const mesh = this.deps.mesh();
    const view = this.deps.view();
    if (!mesh || !view?.ai.auto) return;
    for (const f of body.fixes ?? []) {
      const seg = view.segs.find((s) => s.id === f.seg);
      if (seg && seg.text === f.before && !view.ai.dismissed.has(fixKey(f.seg, f.text))) {
        await mesh.create({ type: 'edit', seg: f.seg, text: f.text, via: 'llm' });
      }
    }
  }
}
