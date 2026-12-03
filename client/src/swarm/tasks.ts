// Schwarm-KI, Teil 1: Welche Aufgaben gibt es gerade?
//
// Alle Geräte leiten aus derselben Sicht (Op-Log) dieselbe Aufgabenliste ab.
// Es gibt keinen Koordinator: Jede Aufgabe hat eine stabile ID und eine Version
// (Hash der Eingaben). Erledigt ist sie, sobald ein Ergebnis-Op mit dieser
// Version im Log steht. Die Stufen bauen aufeinander auf:
//
//   check   – ein Block aus ≤ 12 Zeilen wird auf offensichtliche Erkennungsfehler geprüft
//   block   – Stichpunkte zu einem 5-Minuten-Fenster eines Tagesordnungspunkts
//             (erst, wenn dessen Zeilen geprüft sind)
//   section – Zusammenfassung eines Tagesordnungspunkts aus seinen Blöcken
//   all     – Gesamtzusammenfassung aus allen Tagesordnungspunkten (wenn sonst nichts offen ist)
//
// Qualität: Jedes Ergebnis trägt eine geschätzte Qualität q (Modellstärke ×
// Plausibilität). Ist ein deutlich stärkeres Modell im Netz (≥ UPGRADE × q),
// wird die Aufgabe als „Nachbessern“ wieder geöffnet – mit niedrigster
// Priorität und nur für Geräte, die stark genug sind.
import { merge, sections, speakerOf, type Line } from '../merge';
import type { AiResultView, SessionView } from '../state';
import type { AiKind } from '../types';
import { modelQ } from './models';

export interface Timing {
  /** Fensterbreite für Prüfblöcke. */
  checkWin: number;
  /** Fensterbreite für Zusammenfassungs-Blöcke. */
  sumWin: number;
  /** So lange nach Fensterende auf späte Beiträge anderer Geräte warten. */
  settle: number;
  /** Maximal so viele Zeilen je Prüfaufgabe. */
  checkMax: number;
  /** Maximal so viele Zeilen je Zusammenfassungs-Block. */
  blockMax: number;
  /** Nach dieser Zeit wartet ein Block nicht mehr auf ausstehende Prüfungen. */
  stale: number;
}

export const DEFAULT_TIMING: Timing = { checkWin: 60_000, sumWin: 300_000, settle: 15_000, checkMax: 12, blockMax: 40, stale: 180_000 };

/** Ab diesem Faktor stärkerer Modelle lohnt sich Nachbessern. */
export const UPGRADE = 1.5;
/** Nachbessern kommt nach aller regulären Arbeit. */
const UPGRADE_PRIO = 10;

export interface CheckLine {
  id: string;
  speaker: string;
  text: string;
}

export interface Part {
  title: string;
  text: string;
}

export interface Task {
  id: string;
  ver: string;
  kind: AiKind;
  /** Kleiner = wichtiger. */
  prio: number;
  /** Zeitpunkt (für die Reihenfolge innerhalb einer Stufe). */
  t: number;
  /** Ungefährer Aufwand in Zeichen Eingabe. */
  cost: number;
  title: string;
  done: boolean;
  /** Eingabe abgeschlossen (Fenster zu, Vorstufen fertig)? */
  ready: boolean;
  /** Geschätzte Qualität des vorhandenen Ergebnisses (nur beim Nachbessern). */
  minQ: number;
  /** Stärke des Modells, das das vorhandene Ergebnis erzeugt hat (nur beim Nachbessern). */
  baseQ: number;
  /** Nachbessern eines vorhandenen, schwächeren Ergebnisses. */
  upgrade: boolean;
  lines?: CheckLine[];
  parts?: Part[];
}

const PRIO: Record<AiKind, number> = { check: 0, block: 1, section: 2, all: 3 };

/** FNV-1a, 32 Bit, base36 – reicht als Versionskennung der Eingaben. */
export function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const hm = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Geschätzte Qualität eines Ergebnisses (ältere Ergebnisse ohne q: 1). */
export const resultQ = (r: AiResultView | undefined) => (r ? (typeof r.body.q === 'number' && r.body.q > 0 ? r.body.q : 1) : 0);

/** Stärke des Modells, das ein Ergebnis erzeugt hat. */
export const resultModelQ = (r: AiResultView | undefined) => (r ? modelQ(r.body.model) : 0);

/**
 * Lohnt es sich, ein Ergebnis (Qualität q, erzeugt von einem Modell der Stärke
 * baseQ) mit einem Modell der Stärke workerQ nachzubessern? Nur mit einem echt
 * stärkeren Modell, das zugleich deutlich über der geschätzten Qualität liegt –
 * sonst würde ein gleich starkes Modell schwache Antworten endlos wiederholen.
 */
export const worthUpgrade = (q: number, baseQ: number, workerQ: number) => q > 0 && workerQ > baseQ && workerQ >= q * UPGRADE;

/**
 * Prüfergebnis je Zeile: das hochwertigste (bei Gleichstand das jüngste).
 * Seine Vorschläge gelten; schwächere werden davon überdeckt.
 */
export function bestChecks(view: SessionView): Map<string, AiResultView> {
  const out = new Map<string, AiResultView>();
  for (const r of view.ai.results.values()) {
    if (r.body.kind !== 'check') continue;
    for (const s of r.body.segs ?? []) {
      const cur = out.get(s);
      if (!cur || resultQ(r) > resultQ(cur) || (resultQ(r) === resultQ(cur) && r.l > cur.l)) out.set(s, r);
    }
  }
  return out;
}

/**
 * @param bestQ Stärke des besten gerade verfügbaren Modells im Netz (0 = keins).
 *              Bestimmt, welche Ergebnisse nachgebessert werden sollten.
 */
export function deriveTasks(view: SessionView, now: number, bestQ = 0, timing: Timing = DEFAULT_TIMING): Task[] {
  const lines = merge(view.segs).filter((l) => !l.dupOf && !l.hidden);
  if (!lines.length) return [];
  const results = view.ai.results;
  const lastActivity = Math.max(...view.segs.map((s) => s.t1));
  const idle = now - lastActivity >= timing.settle * 2;
  const closed = (winEnd: number) => idle || now >= winEnd + timing.settle;
  const tasks: Task[] = [];

  // ---------- Prüfen ----------
  const checks = bestChecks(view);
  // Von Menschen korrigierte Zeilen gelten als geprüft – auch für stärkere Modelle.
  const human = (l: Line) => l.edits.some((e) => e.via !== 'llm');
  const isChecked = (l: Line) => checks.has(l.id) || human(l);
  const needsUpgrade = (l: Line) => !human(l) && worthUpgrade(resultQ(checks.get(l.id)), resultModelQ(checks.get(l.id)), bestQ);

  const groups = new Map<string, { win: number; upgrade: boolean; minQ: number; baseQ: number; lines: Line[] }>();
  for (const l of lines) {
    const upgrade = isChecked(l) && needsUpgrade(l);
    if (isChecked(l) && !upgrade) continue;
    const win = Math.floor(l.t0 / timing.checkWin);
    // Nachbessern nur unter Zeilen gleicher Ausgangsqualität bündeln.
    const minQ = upgrade ? resultQ(checks.get(l.id)) : 0;
    const baseQ = upgrade ? resultModelQ(checks.get(l.id)) : 0;
    const key = `${win}|${minQ}|${baseQ}`;
    const g = groups.get(key) ?? { win, upgrade, minQ, baseQ, lines: [] };
    g.lines.push(l);
    groups.set(key, g);
  }
  for (const g of [...groups.values()].sort((a, b) => a.win - b.win || a.minQ - b.minQ)) {
    const ready = closed((g.win + 1) * timing.checkWin);
    for (let i = 0; i < g.lines.length; i += timing.checkMax) {
      const chunk = g.lines.slice(i, i + timing.checkMax);
      const cl = chunk.map((l) => ({ id: l.id, speaker: speakerOf(view, l), text: l.text }));
      tasks.push({
        id: g.upgrade ? `c:${chunk[0].id}:q${g.minQ}` : `c:${chunk[0].id}`,
        ver: '1',
        kind: 'check',
        prio: PRIO.check + (g.upgrade ? UPGRADE_PRIO : 0),
        t: chunk[0].t0,
        cost: cl.reduce((n, l) => n + l.text.length, 0),
        title: `${g.upgrade ? 'Nachprüfen' : 'Prüfen'} ${hm(chunk[0].t0)}`,
        done: false,
        ready,
        minQ: g.minQ,
        baseQ: g.baseQ,
        upgrade: g.upgrade,
        lines: cl,
      });
    }
  }

  /** Status einer Zusammenfassungs-Aufgabe: erledigt, nachzubessern oder offen. */
  const status = (id: string, ver: string) => {
    const r = results.get(id);
    const q = resultQ(r);
    const current = r?.body.ver === ver;
    const baseQ = resultModelQ(r);
    const upgrade = current && worthUpgrade(q, baseQ, bestQ);
    return { r, done: current && !upgrade, upgrade, minQ: upgrade ? q : 0, baseQ: upgrade ? baseQ : 0 };
  };

  // ---------- Zusammenfassen: Blöcke → Tagesordnungspunkte → Gesamt ----------
  const secParts: Part[] = [];
  for (const sec of sections(lines, view.agenda)) {
    if (!sec.lines.length) continue;
    const secKey = sec.id ?? '_';
    const wins = new Map<number, Line[]>();
    for (const l of sec.lines) {
      const w = Math.floor(l.t0 / timing.sumWin);
      const list = wins.get(w) ?? [];
      list.push(l);
      wins.set(w, list);
    }
    const blocks: { task: Task; result?: string; resultId?: string }[] = [];
    for (const [w, wl] of [...wins].sort((a, b) => a[0] - b[0])) {
      const winEnd = (w + 1) * timing.sumWin;
      for (let i = 0; i < wl.length; i += timing.blockMax) {
        const chunk = wl.slice(i, i + timing.blockMax);
        const text = chunk.map((l) => `[${hm(l.t0)}] ${speakerOf(view, l)}: ${l.text}`).join('\n');
        const id = `b:${secKey}:${w}:${i / timing.blockMax}`;
        const ver = hash(text);
        const st = status(id, ver);
        const checksDone = chunk.every(isChecked) || now - winEnd > timing.stale;
        const task: Task = {
          id,
          ver,
          kind: 'block',
          prio: PRIO.block + (st.upgrade ? UPGRADE_PRIO : 0),
          t: chunk[0].t0,
          cost: text.length,
          title: `${st.upgrade ? 'Nachbessern: ' : ''}Notizen ${sec.title} · ${hm(chunk[0].t0)}`,
          done: st.done,
          ready: closed(winEnd) && checksDone,
          minQ: st.minQ,
          baseQ: st.baseQ,
          upgrade: st.upgrade,
          parts: [{ title: sec.title, text }],
        };
        tasks.push(task);
        blocks.push({ task, result: st.r?.body.text, resultId: st.r?.id });
      }
    }
    if (blocks.length === 1) {
      if (blocks[0].result) secParts.push({ title: sec.title, text: blocks[0].result });
      continue;
    }
    // Schrittweise: Ein Tagesordnungspunkt wird neu zusammengefasst, sobald alle
    // bearbeitbaren Blöcke fertig sind – auch wenn er noch läuft.
    const blocksSettled = blocks.every((b) => b.task.done || b.task.upgrade || !b.task.ready);
    const parts = blocks.filter((b) => b.result).map((b) => ({ title: b.task.title, text: b.result! }));
    const id = `s:${secKey}`;
    const ver = hash(blocks.map((b) => b.resultId ?? '-').join(','));
    const st = status(id, ver);
    tasks.push({
      id,
      ver,
      kind: 'section',
      prio: PRIO.section + (st.upgrade ? UPGRADE_PRIO : 0),
      t: sec.lines[0].t0,
      cost: parts.reduce((n, p) => n + p.text.length, 0),
      title: `${st.upgrade ? 'Nachbessern: ' : ''}Zusammenfassung ${sec.title}`,
      done: st.done,
      ready: blocksSettled && parts.length > 0,
      minQ: st.minQ,
      baseQ: st.baseQ,
      upgrade: st.upgrade,
      parts,
    });
    if (st.r?.body.text) secParts.push({ title: sec.title, text: st.r.body.text });
  }

  // Mit nur einem Tagesordnungspunkt ist dessen Zusammenfassung schon die Gesamtfassung.
  if (secParts.length >= 2) {
    const ver = hash(secParts.map((p) => `${p.title}\n${p.text}`).join('\n\n'));
    const st = status('all', ver);
    // Die Gesamtfassung ist die unwichtigste Stufe: nur, wenn sonst nichts Reguläres offen ist.
    const pending = tasks.some((t) => t.ready && !t.done && !t.upgrade);
    tasks.push({
      id: 'all',
      ver,
      kind: 'all',
      prio: PRIO.all + (st.upgrade ? UPGRADE_PRIO : 0),
      t: lines[0].t0,
      cost: secParts.reduce((n, p) => n + p.text.length, 0),
      title: `${st.upgrade ? 'Nachbessern: ' : ''}Gesamtzusammenfassung`,
      done: st.done,
      ready: !pending,
      minQ: st.minQ,
      baseQ: st.baseQ,
      upgrade: st.upgrade,
      parts: secParts,
    });
  }
  return tasks;
}

// ---------- Verteilung ----------

export interface WorkerInfo {
  peer: string;
  /** Geschätzte Tokens pro Sekunde (0 = unbekannt). */
  tps: number;
  /** Stärke des geladenen Modells (siehe modelQ). */
  q: number;
  /** Nimmt gerade auf (Spracherkennung hat Vorrang). */
  rec: boolean;
  /** Arbeitet gerade an einer Aufgabe. */
  busy: boolean;
}

/** Wie viel ein Gerät gerade leisten kann. Aufnehmende Geräte rechnen nur nebenbei. */
export function capacity(w: WorkerInfo): number {
  return Math.max(w.tps, 0.5) * (w.rec ? 0.35 : 1);
}

/**
 * Deterministische Zuteilung offener Aufgaben an freie Geräte: Die wichtigste
 * Aufgabe geht an das leistungsfähigste freie Gerät, das sie nehmen darf, die
 * nächste an das nächstbeste usw. Nachbessern dürfen nur deutlich stärkere
 * Modelle. Jedes Gerät rechnet denselben Plan und nimmt sich nur, was ihm
 * zugeteilt ist; doppelte Arbeit fangen Claims ab.
 */
export function assign(open: Task[], workers: WorkerInfo[]): Map<string, string> {
  const tasks = [...open].sort((a, b) => a.prio - b.prio || a.t - b.t || (a.id < b.id ? -1 : 1));
  const free = workers.filter((w) => !w.busy).sort((a, b) => capacity(b) - capacity(a) || (a.peer < b.peer ? -1 : 1));
  const out = new Map<string, string>();
  for (const t of tasks) {
    if (!free.length) break;
    const i = free.findIndex((w) => eligible(t, w.q));
    if (i < 0) continue;
    out.set(t.id, free[i].peer);
    free.splice(i, 1);
  }
  return out;
}

/** Darf ein Gerät mit Modellstärke q diese Aufgabe nehmen? */
/**
 * Mindest-Modellstärke je Aufgabe (10 je Mrd. Parameter). Gemessen mit echten
 * Transkripten: Unter 1 Mrd. erfinden Modelle beim Zusammenfassen Fakten, und
 * Hörfehler korrigieren selbst 1-Mrd.-Modelle meist falsch – schlechte Vorschläge
 * sind schlimmer als keine. Kleinere Geräte warten dann einfach.
 */
export const MIN_Q: Record<AiKind, number> = { check: 15, block: 10, section: 10, all: 10 };

export const eligible = (t: Task, q: number) => q >= MIN_Q[t.kind] && (!t.upgrade || worthUpgrade(t.minQ, t.baseQ, q));

/** Wer gewinnt, wenn zwei Geräte gleichzeitig dieselbe Aufgabe beanspruchen? Der frühere Claim, sonst die kleinere Peer-ID. */
export function claimWins(a: { peer: string; at: number }, b: { peer: string; at: number }): boolean {
  return a.at < b.at || (a.at === b.at && a.peer < b.peer);
}
