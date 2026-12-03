// Schwarm-KI, Teil 4: Bedienung. Jedes Gerät entscheidet selbst, ob es mitrechnet
// (einmaliger Download des Modells). Einstellungen für die ganze Sitzung
// (Glossar, automatische Übernahme) sind Ops und gelten für alle.
import { appConfig } from '../auth';
import { personColor } from '../layout';
import type { Mesh } from '../mesh';
import { memberName, type SessionView } from '../state';
import { fill, fmtTime, h } from '../ui';
import { modelsFor, SOURCE_LABEL, sources, type CatalogEntry, type Source } from './catalog';
import { detectCaps, modelQ, pickModel, usesWebgpu, type DeviceCaps } from './models';
import type { Swarm } from './swarm';
import { MIN_Q } from './tasks';

const short = (m: string) => m.split('/').pop() ?? m;

const GUARD = 'ohrwurm.swarm.loading';
const loadGuard = {
  set: (v: { label: string; params: number; gpu: boolean }) => localStorage.setItem(GUARD, JSON.stringify(v)),
  read: (): { label: string; params: number; gpu: boolean } | null => {
    try {
      return JSON.parse(localStorage.getItem(GUARD) || 'null');
    } catch {
      return null;
    }
  },
  clear: () => localStorage.removeItem(GUARD),
};

/** Qualitätsstufe als Sterne (1–5) mit Zahl im Tooltip. */
export function qualityBadge(q: number, model: string): HTMLElement {
  const stars = Math.max(1, Math.min(5, Math.round(Math.log2(Math.max(q, 1)) - 0.3)));
  return h('span', { class: 'qbadge', title: `Geschätzte Qualität ${q} (Modell ${short(model)}, Stärke ${modelQ(model)})` }, '★'.repeat(stars) + '☆'.repeat(5 - stars));
}

export function swarmPanel(opts: { swarm: Swarm; mesh: () => Mesh | undefined; view: () => SessionView | undefined }) {
  const { swarm } = opts;
  const cfg = appConfig();
  const allowedSources = sources(cfg);
  const hfBase = cfg.hfBase ?? 'https://huggingface.co';
  let caps: DeviceCaps | null = null;
  /** Hinweis, falls der letzte Ladeversuch die Seite abgeschossen hat. */
  let crashNote = '';
  const crashed = loadGuard.read(); // vor dem onState-Abo lesen (das räumt sofort auf)
  void detectCaps().then((c) => {
    caps = c;
    if (crashed) {
      // Die Seite ist beim Laden gestorben (Speicher voll, GPU-Absturz). Nicht wieder
      // automatisch laden – sonst stürzt sie in Endlosschleife ab und auch die Aufnahme steht.
      const smaller = models()
        .filter((m) => m.params < crashed.params)
        .sort((a, b) => b.params - a.params)[0];
      const next = crashed.gpu ? { device: 'wasm' as const } : smaller ? { model: smaller.id } : {};
      swarm.saveSettings({ on: false, ...next });
      crashNote =
        `Beim letzten Laden von ${crashed.label} ist der Browser abgestürzt (zu wenig Speicher). ` +
        (crashed.gpu ? 'Neuer Versuch rechnet ohne Grafikkarte (WASM).' : smaller ? `Neuer Versuch mit dem kleineren ${smaller.label}.` : 'Dieses Gerät ist für die Schwarm-KI wohl zu knapp bemessen.');
    } else if (swarm.settings.on) load();
    render();
  });
  // Ladewächter: bleibt nur stehen, wenn die Seite während des Ladens stirbt.
  swarm.engine.onState((s) => {
    if (s.phase !== 'loading') loadGuard.clear();
  });

  /** Gewählte Quelle: Geräte-Einstellung, sonst Standard des Servers (meist Hugging Face). */
  const source = (): Source => (swarm.settings.source && allowedSources.includes(swarm.settings.source) ? swarm.settings.source : (allowedSources[0] ?? 'local'));
  const models = (): CatalogEntry[] => modelsFor(source(), cfg);
  /** Gewähltes Modell: von Hand oder automatisch passend zum Gerät. */
  const chosen = (): CatalogEntry | undefined => {
    const list = models();
    return list.find((m) => m.id === swarm.settings.model) ?? (caps ? pickModel(list, caps) : undefined);
  };
  const sizeOf = (m: CatalogEntry) => (caps && usesWebgpu(caps, swarm.settings.device) ? m.webgpu.mb : m.wasm.mb);
  const fmtMB = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1).replace('.', ',')} GB` : `${mb} MB`);
  // Hugging Face direkt gesperrt (Firewall, Bot-Prüfung)? Dann automatisch über den Relay.
  const fallback = (): Source | undefined => (source() === 'hf' && allowedSources.includes('relay') ? 'relay' : undefined);
  const load = () => {
    const m = chosen();
    if (swarm.settings.on && m && caps) loadGuard.set({ label: m.label, params: m.params, gpu: usesWebgpu(caps, swarm.settings.device) });
    swarm.apply(m, source(), hfBase, fallback());
  };

  const sourceSel = h('select', {
    onchange: () => {
      swarm.saveSettings({ source: sourceSel.value as Source, model: 'auto' });
      load();
      render();
    },
  });

  const toggle = h('button', { class: 'primary', onclick: () => onToggle() });
  const status = h('div', { class: 'small' });
  const workersEl = h('div', { class: 'swarm-workers' });
  const tasksEl = h('div', { class: 'small' });
  const activityEl = h('ul', { class: 'small muted swarm-log' });

  const modelSel = h('select', {
    onchange: () => {
      swarm.saveSettings({ model: modelSel.value });
      load();
      render();
    },
  });
  const devSel = h(
    'select',
    {
      onchange: () => {
        swarm.saveSettings({ device: devSel.value as 'auto' | 'webgpu' | 'wasm' });
        load();
        render();
      },
    },
    [
      ['auto', 'automatisch'],
      ['webgpu', 'WebGPU'],
      ['wasm', 'WASM (CPU)'],
    ].map(([v, l]) => h('option', { value: v, selected: v === swarm.settings.device }, l)),
  );
  const autoCb = h('input', { type: 'checkbox' });
  autoCb.addEventListener('change', () => void opts.mesh()?.create({ type: 'aiconf', auto: autoCb.checked }));
  const glossary = h('textarea', { rows: 2, maxlength: 2000, placeholder: 'Namen & Fachbegriffe für alle, z. B. „Frau Özdemir, Kubernetes, KPI“' });
  glossary.addEventListener('change', () => void opts.mesh()?.create({ type: 'aiconf', glossary: glossary.value.trim() }));

  function onToggle() {
    crashNote = '';
    swarm.saveSettings({ on: !swarm.settings.on });
    load();
    render();
  }

  function renderStatus() {
    const s = swarm.engine.state;
    const model = chosen();
    if (!model) {
      fill(status, h('span', { class: 'muted' }, `Aus der Quelle „${SOURCE_LABEL[source()]}“ ist kein Textmodell verfügbar – bitte unter „⚙️ Modell“ eine andere Quelle wählen.`));
      toggle.disabled = true;
      return;
    }
    toggle.disabled = false;
    toggle.textContent = swarm.settings.on ? '⏹ Nicht mehr mitrechnen' : '🧠 Dieses Gerät rechnet mit';
    toggle.className = swarm.settings.on ? '' : 'primary';
    if (!swarm.settings.on && crashNote) {
      fill(status, h('span', { class: 'warn' }, crashNote));
      return;
    }
    // Was kann dieses Modell übernehmen? (Mindeststärken aus Messungen, siehe MIN_Q)
    const q = modelQ(model.id);
    const tooSmall = q < MIN_Q.block;
    const capNote = tooSmall
      ? h('div', { class: 'warn' }, `⚠️ ${model.label} ist für diese Aufgaben zu ungenau (erfindet Inhalte, korrigiert falsch) – dieses Gerät bekäme keine Aufgaben. Zusammenfassen ab Gemma 3 1B, Hörfehler korrigieren ab Qwen2.5 1.5B.`)
      : q < MIN_Q.check
        ? h('div', { class: 'muted' }, `${model.label} übernimmt nur das Zusammenfassen – zum Korrigieren von Hörfehlern ist es zu ungenau.`)
        : null;
    if (!swarm.settings.on) {
      fill(status, capNote, h('span', { class: 'muted' }, `Lädt einmalig ${model.label} (${fmtMB(sizeOf(model))}, ${SOURCE_LABEL[source()]}) und rechnet dann im Browser mit. Es verlässt nichts das Gerät außer den Ergebnissen.`));
      return;
    }
    if (s.phase === 'loading') {
      fill(status, `Lade ${short(s.model ?? '')} … ${Math.round((s.progress ?? 0) * 100)} %`, s.message ? h('span', { class: 'warn' }, ` · ${s.message}`) : null);
    } else if (s.phase === 'error') {
      fill(status, h('span', { class: 'bad' }, `KI-Modell: ${s.message}`));
    } else if (s.phase === 'ready') {
      const cur = swarm.current;
      fill(
        status,
        h('span', { class: 'ok' }, '● bereit'),
        ` · ${short(s.model ?? '')} · ${s.device} · ≈ ${s.tps.toFixed(1)} Tokens/s · Stärke ${swarm.myQ}`,
        cur ? h('div', null, `Rechnet gerade: ${cur.task.title}`) : tooSmall ? null : h('div', { class: 'muted' }, 'Wartet auf Arbeit.'),
        capNote,
      );
    }
  }

  function renderWorkers() {
    const view = opts.view();
    if (!view) return;
    const ws = swarm.workers();
    const loading = swarm.loadingPeers();
    if (!ws.length && !loading.length) {
      fill(workersEl, h('p', { class: 'small muted' }, 'Noch rechnet kein Gerät mit. Je mehr Geräte (z. B. Tablets) mitmachen, desto schneller geht es.'));
      return;
    }
    fill(
      workersEl,
      ws.map((w) => {
        const name = w.self ? 'Dieses Gerät' : memberName(view, w.peer);
        const model = w.self ? (swarm.engine.state.model ?? '') : (w.hb?.model ?? '');
        const what = w.self ? swarm.current?.task.title : [...swarm.claims.values()].find((c) => c.peer === w.peer)?.title;
        return h(
          'div',
          { class: 'swarm-worker' },
          h('span', { class: 'dot', style: `background:${personColor(name)}` }),
          h('strong', null, name),
          h('span', { class: 'small muted' }, ` ${short(model)} · ${w.tps.toFixed(1)} T/s${w.rec ? ' · 🎙 nimmt auf' : ''}`),
          h('span', { class: `small ${w.busy ? 'warn' : 'ok'}` }, w.busy ? ` · ${what ?? 'beschäftigt'}` : ' · frei'),
        );
      }),
      loading.map(([peer]) => h('div', { class: 'swarm-worker small muted' }, `${memberName(view, peer)} lädt ein Modell …`)),
    );
  }

  function renderTasks() {
    const tasks = swarm.tasks;
    const done = tasks.filter((t) => t.done).length;
    const running = tasks.filter((t) => !t.done && swarm.claimedBy(t.id)).length;
    const open = tasks.filter((t) => t.ready && !t.done).length - running;
    const waiting = tasks.filter((t) => !t.ready && !t.done).length;
    const upgrades = tasks.filter((t) => t.upgrade).length;
    fill(
      tasksEl,
      tasks.length
        ? `Aufgaben: ${done} erledigt · ${running} in Arbeit · ${Math.max(0, open)} offen · ${waiting} warten auf mehr Text${upgrades ? ` · ${upgrades} zum Nachbessern (stärkeres Modell im Netz)` : ''}`
        : 'Noch keine Aufgaben – sie entstehen, sobald gesprochen wird.',
    );
    fill(activityEl, swarm.activity.map((a) => h('li', null, `${fmtTime(a.at)} ${a.text}`)));
  }

  function render() {
    const view = opts.view();
    const list = models();
    const auto = caps ? pickModel(list, caps) : undefined;
    fill(sourceSel, allowedSources.map((s) => h('option', { value: s, selected: s === source() }, SOURCE_LABEL[s])));
    fill(
      modelSel,
      h('option', { value: 'auto', selected: !list.some((m) => m.id === swarm.settings.model) }, `automatisch passend zum Gerät${auto ? ` (${auto.label})` : ''}`),
      list.map((m) =>
        h(
          'option',
          { value: m.id, selected: swarm.settings.model === m.id },
          `${m.label} · ${fmtMB(sizeOf(m))} · Stärke ${modelQ(m.id)}${caps && m.params > (auto?.params ?? 0) ? ' · evtl. zu groß für dieses Gerät' : ''}${m.note ? ` · ${m.note}` : ''}`,
        ),
      ),
    );
    if (view) {
      autoCb.checked = view.ai.auto;
      if (document.activeElement !== glossary) glossary.value = view.ai.glossary;
    }
    renderStatus();
    renderWorkers();
    renderTasks();
  }

  const el = h(
    'details',
    { class: 'card fold swarm', open: true },
    h('summary', null, h('span', { class: 'fold-title' }, '🧠 Schwarm-KI'), h('span', { class: 'small muted' }, ' – alle Geräte prüfen und fassen gemeinsam zusammen')),
    h('p', { class: 'small muted' }, 'Ein kleines Sprachmodell läuft direkt im Browser – wie die Spracherkennung. Die Arbeit wird je nach Auslastung auf alle mitrechnenden Geräte verteilt. Ist ein stärkeres Modell dabei, bessert es schwächere Ergebnisse nach.'),
    h('div', { class: 'row' }, toggle),
    status,
    h('h4', null, 'Rechnende Geräte'),
    workersEl,
    tasksEl,
    activityEl,
    h('label', { class: 'chip' }, autoCb, 'Korrekturen automatisch übernehmen (für alle)'),
    h('label', null, 'Namen & Fachbegriffe (für alle)', glossary),
    h(
      'details',
      { class: 'settings' },
      h('summary', null, '⚙️ Modell für dieses Gerät'),
      h('div', { class: 'grid' }, h('label', null, 'Laden', sourceSel), h('label', null, 'Modell', modelSel), h('label', null, 'Rechnen mit', devSel)),
      h('p', { class: 'small muted' }, 'Größere Modelle liefern bessere Ergebnisse und bessern die kleiner Geräte nach, brauchen aber mehr Speicher und Zeit. Einmal geladen, bleibt das Modell im Browser-Cache.'),
    ),
  );

  return { el, render };
}
