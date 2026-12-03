// Schwarm-KI, Teil 2: Prompts für kleine Modelle im Browser und das Auswerten
// der Antworten. Kleine Modelle (0,5–1,5 Mrd. Parameter) können kein zuverlässiges
// JSON – deshalb ein schlichtes Zeilenformat „Nummer: Text“, das wir selbst
// vergleichen. Alles, was nach Umformulieren aussieht, wird verworfen.
import type { AiFix } from '../types';
import type { Task } from './tasks';

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Prompt {
  messages: ChatMsg[];
  maxTokens: number;
  /** Gegen Wiederholungsschleifen kleiner Modelle (nur beim Zusammenfassen – beim Prüfen muss kopiert werden). */
  repetitionPenalty?: number;
  noRepeatNgram?: number;
}

const ANTI_LOOP = { repetitionPenalty: 1.15, noRepeatNgram: 6 };

const FACTS =
  'Arbeite ausschließlich mit dem gelieferten Text. Erfinde nichts. Nenne Personen so, wie sie im Text stehen. ' +
  'Der Text stammt aus automatischer Spracherkennung und kann Hörfehler enthalten. Antworte auf Deutsch.';

export function buildPrompt(task: Task, ctx: { title: string; glossary: string }): Prompt {
  const gl = ctx.glossary.trim() ? `Bekannte Namen und Fachbegriffe: ${ctx.glossary.trim()}\n\n` : '';
  switch (task.kind) {
    case 'check': {
      const lines = task.lines ?? [];
      const chars = lines.reduce((n, l) => n + l.text.length + 6, 0);
      return {
        maxTokens: Math.min(1500, Math.ceil(chars / 2.5) + 48),
        // Ein Beispiel zeigt kleinen Modellen besser als jede Regel, was gemeint ist:
        // ähnlich klingende Fehlhörungen ersetzen, alles andere stehen lassen.
        messages: [
          {
            role: 'system',
            content:
              'Du korrigierst Zeilen aus einer automatischen Spracherkennung (Deutsch). Typische Fehler sind falsch gehörte Wörter, ' +
              'die ähnlich klingen wie das gemeinte Wort, getrennt geschriebene Wörter, Rechtschreibung und Zeichensetzung. ' +
              'Ersetze solche Fehler durch das gemeinte Wort. Behalte Satzbau und Wortwahl sonst bei, ergänze nichts. ' +
              'Ist eine Zeile richtig, gib sie unverändert zurück. Antworte nur mit den Zeilen im Format „Nummer: Text“.',
          },
          {
            role: 'user',
            content: '1: Wir beginnen mit der Tages Ordnung.\n2: Das Budget steigt um zehn pro zent.\n3: Frau Meier hat das gestern geschickt.\n4: Kanst du mir sagen, wie so der Zerwer nicht leuft?',
          },
          {
            role: 'assistant',
            content: '1: Wir beginnen mit der Tagesordnung.\n2: Das Budget steigt um zehn Prozent.\n3: Frau Meier hat das gestern geschickt.\n4: Kannst du mir sagen, wieso der Server nicht läuft?',
          },
          { role: 'user', content: `${gl}${lines.map((l, i) => `${i + 1}: ${l.text}`).join('\n')}` },
        ],
      };
    }
    case 'block':
      return {
        ...ANTI_LOOP,
        maxTokens: 320,
        messages: [
          { role: 'system', content: `Du schreibst knappe Sitzungsnotizen. ${FACTS}` },
          {
            role: 'user',
            content:
              `${gl}Ausschnitt aus „${task.parts?.[0]?.title ?? ''}“ der Sitzung „${ctx.title}“:\n\n${task.parts?.[0]?.text ?? ''}\n\n` +
              'Fasse diesen Ausschnitt in 2 bis 6 kurzen Stichpunkten zusammen (beginne jede Zeile mit „- “). ' +
              'Halte fest, wer welche Position vertritt, Zahlen, Beschlüsse, Aufgaben und offene Fragen.',
          },
        ],
      };
    case 'section':
      return {
        ...ANTI_LOOP,
        maxTokens: 400,
        messages: [
          { role: 'system', content: `Du schreibst knappe Sitzungsprotokolle. ${FACTS}` },
          {
            role: 'user',
            content:
              `Notizen zu „${task.title.replace(/^Zusammenfassung /, '')}“ der Sitzung „${ctx.title}“, in zeitlicher Reihenfolge:\n\n` +
              `${(task.parts ?? []).map((p) => p.text.trim()).join('\n\n')}\n\n` +
              'Fasse diese Notizen in höchstens 8 Stichpunkten zusammen (beginne jede Zeile mit „- “). Doppeltes nur einmal.',
          },
        ],
      };
    case 'all':
      return {
        ...ANTI_LOOP,
        maxTokens: 600,
        messages: [
          { role: 'system', content: `Du schreibst knappe Ergebnisprotokolle. ${FACTS}` },
          {
            role: 'user',
            // Ausfüllvorlage statt Anweisung über Überschriften – kleine Modelle schreiben sonst über die Überschriften selbst.
            content:
              `Notizen der Sitzung „${ctx.title}“:\n\n` +
              `${(task.parts ?? []).map((p) => `${p.title}\n${p.text.trim()}`).join('\n\n')}\n\n` +
              'Fülle diese Vorlage nur mit Inhalten aus den Notizen. Gibt es zu einem Punkt nichts, schreibe „- keine“.\n\n' +
              '### Überblick\n- …\n\n### Beschlüsse\n- …\n\n### Aufgaben\n- …\n\n### Offene Punkte\n- …',
          },
        ],
      };
  }
}

/** Levenshtein-Abstand auf Zeichenebene (für kurze Zeilen völlig ausreichend). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Ist das eine plausible kleine Korrektur – oder hat das Modell umformuliert,
 * gekürzt oder halluziniert? Nur Ersteres wird übernommen.
 */
export function plausibleFix(before: string, after: string): boolean {
  const a = norm(before);
  const b = norm(after);
  if (!b || a === b) return false;
  if (/^(korrigiert|korrektur|hinweis|anmerkung)\b/i.test(b)) return false;
  const longer = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) > 6 + 0.25 * a.length) return false;
  // Fehlhörungen ändern ganze Wörter („Zonen-Shine“ → „Sonnenschein“) – das darf sein,
  // solange die Zeile etwa gleich viele Wörter behält (kein Umformulieren, Kürzen, Ergänzen).
  const words = (t: string) => t.split(/\s+/).length;
  if (Math.abs(words(a) - words(b)) > 1 + Math.floor(words(a) / 5)) return false;
  return editDistance(a, b) <= Math.max(3, 0.45 * longer);
}

/**
 * Plausibilität einer Antwort (0–1): Hat das Modell das Format eingehalten?
 * Multipliziert mit der Modellstärke ergibt das die geschätzte Qualität.
 */
export function answerFactor(task: Task, output: string): number {
  if (task.kind === 'check') {
    const n = task.lines?.length ?? 0;
    if (!n) return 1;
    const got = new Set(stripThink(output).split('\n').map((l) => /^\s*(?:zeile\s*)?(\d{1,3})\s*[:.)]/i.exec(l)?.[1]).filter(Boolean));
    return Math.max(0.2, Math.min(1, got.size / n));
  }
  const t = output.trim();
  if (t.length < 20) return 0.2;
  let f = 1;
  const r = repetition(t);
  if (r > 0.4) f *= 0.3; // Endlosschleife: Inhalt kaum brauchbar
  else if (r > 0.15) f *= 0.7;
  const input = (task.parts ?? []).map((p) => p.text).join('\n');
  // Abgeschrieben statt zusammengefasst: Zeitstempel-Zeilen aus dem Protokoll oder kaum kürzer.
  const stamped = t.split('\n').filter((l) => /\[\s*\d{1,2}\s*:\s*\*?\s*\d{2}\s*\]/.test(l)).length;
  if (stamped >= 2) f *= 0.3;
  else if (input.length > 300 && t.length > 0.8 * input.length) f *= 0.5;
  const g = grounding(input, t);
  if (g < 0.4) f *= 0.4; // erzählt überwiegend, was nicht im Text steht
  else if (g < 0.6) f *= 0.7;
  if (!/^\s*[-*•]\s/m.test(t)) f *= 0.8; // keine Stichpunkte
  if (task.kind === 'all' && !/###/.test(t)) f *= 0.8; // Überschriften fehlen
  return f;
}

export function parseCheck(task: Task, output: string): AiFix[] {
  const lines = task.lines ?? [];
  const seen = new Set<number>();
  const fixes: AiFix[] = [];
  for (const raw of stripThink(output).split('\n')) {
    const m = /^\s*(?:zeile\s*)?(\d{1,3})\s*[:.)]\s*(.*)$/i.exec(raw);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= lines.length || seen.has(idx)) continue;
    seen.add(idx);
    const src = lines[idx];
    const text = norm(m[2].replace(/^["„“]|["“”]$/g, ''));
    if (plausibleFix(src.text, text)) fixes.push({ seg: src.id, before: src.text, text });
  }
  return fixes;
}

/** Sätze bzw. Zeilen, an denen sich Wiederholungen erkennen lassen. */
function sentences(t: string): string[] {
  return t
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 3);
}

const STEM = 5;
const contentWords = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 5 && !/^(keine|beschlüsse|aufgaben|überblick|offene|punkte)$/.test(w))
    .map((w) => w.slice(0, STEM));

/**
 * Bodenhaftung (0–1): Welcher Anteil der inhaltstragenden Wörter der Antwort
 * kommt (im Wortstamm) auch in der Eingabe vor? Niedrig = Halluzination.
 */
export function grounding(input: string, output: string): number {
  const out = contentWords(output);
  if (!out.length) return 1;
  const src = new Set(contentWords(input));
  return out.filter((w) => src.has(w)).length / out.length;
}

/** Anteil doppelter Sätze (0 = keine Wiederholung, → 1 = Endlosschleife). */
export function repetition(t: string): number {
  const s = sentences(t);
  return s.length ? 1 - new Set(s).size / s.length : 0;
}

/** Denk-Blöcke entfernen (Qwen3 u. a.) – auch vor dem Auswerten von Prüfungen. */
export const stripThink = (t: string) => t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();

/** Aufräumen: Denk-Blöcke, Vorreden, wiederholte Sätze und überlange Antworten entfernen. */
export function cleanSummary(output: string): string {
  const seen = new Set<string>();
  const lines = stripThink(output)
    .replace(/^\s*(hier (ist|sind)|gerne|natürlich)[^\n]*:\s*\n/i, '')
    .split('\n')
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/)
        .filter((s) => {
          const k = s.trim().toLowerCase();
          if (k.length <= 3 || /^#/.test(k)) return true;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .join(' '),
    )
    .filter((line, i, all) => line.trim() || (i > 0 && all[i - 1].trim()));
  return lines.join('\n').trim().slice(0, 8_000);
}
