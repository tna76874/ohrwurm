import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiResultView, SegView, SessionView } from '../state';
import type { AiResultBody } from '../types';
import { CATALOG, modelsFor, sources } from './catalog';
import { budgetB, modelQ, paramsB, pickModel } from './models';
import { answerFactor, cleanSummary, grounding, parseCheck, plausibleFix, repetition } from './prompts';
import { assign, bestChecks, claimWins, DEFAULT_TIMING, deriveTasks, eligible, type Task } from './tasks';

const T0 = Date.UTC(2026, 11, 3, 9, 0, 0);

function seg(id: string, t: number, text: string, extra: Partial<SegView> = {}): SegView {
  return {
    id,
    author: id.split(':')[0],
    t0: t,
    t1: t + 3000,
    rms: 0.1,
    text,
    origText: text,
    speaker: 'Anna',
    origSpeaker: 'Anna',
    hidden: false,
    flagged: false,
    edits: [],
    speakerChanges: [],
    ...extra,
  };
}

let lamport = 0;
function result(by: string, body: Omit<AiResultBody, 'type' | 'ms' | 'model'> & { model?: string }): AiResultView {
  const l = ++lamport;
  return { id: `${by}:${l}`, by, at: T0, l, body: { type: 'ai', ms: 1, model: body.model ?? 'org/Qwen2.5-0.5B-Instruct', ...body } };
}

function view(segs: SegView[], results: AiResultView[] = []): SessionView {
  return {
    title: 'Test',
    recording: true,
    agenda: [],
    segs,
    members: [],
    summaries: [],
    loc: {} as SessionView['loc'],
    ai: { results: new Map(results.map((r) => [r.body.task, r])), dismissed: new Set(), auto: false, glossary: '' },
  };
}

// 15 Zeilen in den ersten zwei Minuten (alle von Gerät „aaaaaaaaaaaaaaaa“).
const P = 'aaaaaaaaaaaaaaaa';
const segs = Array.from({ length: 15 }, (_, i) => seg(`${P}:${i + 2}`, T0 + i * 8000, `Satz Nummer ${i} über den Haushalt.`));

test('Prüfaufgaben entstehen erst, wenn das Fenster zu ist, und sind höchstens 12 Zeilen groß', () => {
  const v = view(segs);
  const early = deriveTasks(v, T0 + 30_000);
  assert.ok(early.filter((t) => t.kind === 'check').every((t) => !t.ready));
  // 140 s: beide Minutenfenster zu, Gespräch ruht, aber die 3-Minuten-Frist für Blöcke ist nicht um.
  const later = deriveTasks(v, T0 + 140_000);
  const checks = later.filter((t) => t.kind === 'check');
  assert.ok(checks.length >= 2);
  assert.ok(checks.every((t) => t.ready && (t.lines?.length ?? 0) <= DEFAULT_TIMING.checkMax));
  assert.equal(checks.flatMap((t) => t.lines!).length, 15);
  // Blöcke warten auf die Prüfung – höchstens bis zur Frist.
  assert.ok(later.filter((t) => t.kind === 'block').every((t) => !t.ready));
  assert.ok(deriveTasks(v, T0 + 10 * 60_000).filter((t) => t.kind === 'block').every((t) => t.ready));
});

test('Geprüfte Zeilen erzeugen keine neue Prüfaufgabe; danach ist der Block dran, dann die Gesamtfassung', () => {
  const ids = segs.map((s) => s.id);
  const r = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 5 });
  const tasks = deriveTasks(view(segs, [r]), T0 + 10 * 60_000);
  assert.equal(tasks.filter((t) => t.kind === 'check').length, 0);
  const block = tasks.find((t) => t.kind === 'block')!;
  assert.ok(block.ready && !block.done);
  const all = tasks.find((t) => t.kind === 'all');
  assert.equal(all, undefined, 'ohne Blockergebnis noch keine Gesamtfassung');

  const b = result('w2', { task: block.id, ver: block.ver, kind: 'block', text: '- Haushalt besprochen', q: 5 });
  // Nur ein Tagesordnungspunkt: dessen Notizen sind schon die Gesamtfassung – keine Extra-Aufgabe.
  assert.equal(deriveTasks(view(segs, [r, b]), T0 + 10 * 60_000).find((t) => t.kind === 'all'), undefined);
});

test('Ab zwei Tagesordnungspunkten entsteht eine Gesamtzusammenfassung aus beiden', () => {
  const ids = segs.map((s) => s.id);
  const r = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 5 });
  const v = view(segs, [r]);
  v.agenda = [{ id: 'top1', title: 'Haushalt', t: T0 + 60_000, by: 'x' }];
  const now = T0 + 10 * 60_000;
  const blocks = deriveTasks(v, now).filter((t) => t.kind === 'block');
  assert.equal(blocks.length, 2);
  const res = blocks.map((bl, i) => result('w2', { task: bl.id, ver: bl.ver, kind: 'block', text: `- Punkt ${i}`, q: 5 }));
  const v2 = view(segs, [r, ...res]);
  v2.agenda = v.agenda;
  const all = deriveTasks(v2, now).find((t) => t.kind === 'all')!;
  assert.ok(all.ready && !all.done);
  assert.deepEqual(all.parts?.map((p) => p.text), ['- Punkt 0', '- Punkt 1']);
});

test('Ändert sich der Text, wird der Block neu zusammengefasst', () => {
  const ids = segs.map((s) => s.id);
  const r = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 5 });
  const block = deriveTasks(view(segs, [r]), T0 + 10 * 60_000).find((t) => t.kind === 'block')!;
  const b = result('w2', { task: block.id, ver: block.ver, kind: 'block', text: '- x', q: 5 });
  const edited = segs.map((s, i) => (i === 3 ? { ...s, text: 'Korrigierter Satz.', edits: [{ by: 'w9', at: T0, value: 'Korrigierter Satz.', via: 'llm' }] } : s));
  const again = deriveTasks(view(edited, [r, b]), T0 + 10 * 60_000).find((t) => t.id === block.id)!;
  assert.equal(again.done, false);
});

test('Stärkeres Modell im Netz: Ergebnisse werden zum Nachbessern geöffnet – nur für starke Geräte', () => {
  const ids = segs.map((s) => s.id);
  const r = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 5 });
  const now = T0 + 10 * 60_000;
  assert.equal(deriveTasks(view(segs, [r]), now, 5).filter((t) => t.upgrade).length, 0);
  const tasks = deriveTasks(view(segs, [r]), now, 15);
  const ups = tasks.filter((t) => t.upgrade && t.kind === 'check');
  assert.ok(ups.length >= 1);
  assert.ok(ups.every((t) => t.minQ === 5 && t.baseQ === 5 && t.prio >= 10));
  // Das Nachbessern kommt nach regulärer Arbeit und geht nur an das starke Gerät.
  const plan = assign(tasks.filter((t) => t.ready && !t.done), [
    { peer: 'klein', tps: 50, q: 5, rec: false, busy: false },
    { peer: 'gross', tps: 10, q: 15, rec: false, busy: false },
  ]);
  for (const t of ups) assert.notEqual(plan.get(t.id), 'klein');
  // Nach dem Nachprüfen gilt das bessere Ergebnis.
  const better = result('w3', { task: ups[0].id, ver: '1', kind: 'check', segs: ups[0].lines!.map((l) => l.id), fixes: [], q: 15, model: 'org/Qwen2.5-1.5B-Instruct' });
  assert.equal(bestChecks(view(segs, [r, better])).get(ups[0].lines![0].id)?.by, 'w3');
});

test('Schwache Antwort eines Modells wird NICHT vom gleich starken Modell endlos wiederholt', () => {
  // Regression: Qualität 2 (Format verfehlt) bei Modellstärke 15 – im Netz nur Stärke 15.
  const ids = segs.map((s) => s.id);
  const model = 'org/Qwen2.5-1.5B-Instruct';
  const weak = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 2, model });
  const now = T0 + 10 * 60_000;
  assert.equal(deriveTasks(view(segs, [weak]), now, 15).filter((t) => t.upgrade).length, 0);
  // Ein etwas stärkeres Modell (Stärke 20) darf die schwache Antwort nachbessern …
  const ups = deriveTasks(view(segs, [weak]), now, 20).filter((t) => t.upgrade);
  assert.ok(ups.length > 0);
  assert.ok(ups.every((t) => eligible(t, 20) && !eligible(t, 15)));
  // … eine gute Antwort (q 15) aber erst ein deutlich stärkeres.
  const good = result('w1', { task: `c:${ids[0]}`, ver: '1', kind: 'check', segs: ids, fixes: [], q: 15, model });
  assert.equal(deriveTasks(view(segs, [good]), now, 20).filter((t) => t.upgrade).length, 0);
  assert.ok(deriveTasks(view(segs, [good]), now, 30).some((t) => t.upgrade));
});

test('Zu kleine Modelle bekommen keine Aufgaben, für die sie nachweislich nicht taugen', () => {
  const t = (kind: Task['kind']): Task => ({ id: kind, ver: '1', kind, prio: 0, t: 0, cost: 1, title: kind, done: false, ready: true, minQ: 0, baseQ: 0, upgrade: false });
  assert.ok(!eligible(t('check'), 10) && eligible(t('check'), 15));
  assert.ok(!eligible(t('block'), 6) && eligible(t('block'), 10));
  const plan = assign([t('check'), t('block')], [{ peer: 'ipad', tps: 9, q: 5, rec: false, busy: false }]);
  assert.equal(plan.size, 0);
});

test('Von Menschen korrigierte Zeilen werden weder geprüft noch nachgebessert', () => {
  const human = segs.map((s) => ({ ...s, edits: [{ by: 'x', at: T0, value: s.text }] }));
  assert.equal(deriveTasks(view(human), T0 + 10 * 60_000, 50).filter((t) => t.kind === 'check').length, 0);
});

test('Verteilung: wichtigste Aufgabe ans schnellste freie Gerät, aufnehmende Geräte nachrangig', () => {
  const mk = (id: string, prio: number, t: number): Task => ({ id, ver: '1', kind: 'check', prio, t, cost: 10, title: id, done: false, ready: true, minQ: 0, baseQ: 0, upgrade: false });
  const plan = assign([mk('b', 1, 0), mk('a', 0, 5), mk('c', 0, 9)], [
    { peer: 'ipad', tps: 6, q: 15, rec: false, busy: false },
    { peer: 'laptop', tps: 30, q: 15, rec: true, busy: false }, // 30 × 0,35 = 10,5
    { peer: 'pc', tps: 40, q: 15, rec: false, busy: true },
  ]);
  assert.equal(plan.get('a'), 'laptop');
  assert.equal(plan.get('c'), 'ipad');
  assert.equal(plan.get('b'), undefined);
  assert.ok(claimWins({ peer: 'z', at: 1 }, { peer: 'a', at: 2 }));
  assert.ok(claimWins({ peer: 'a', at: 2 }, { peer: 'z', at: 2 }));
});

test('Korrekturen: kleine Fehler ja, Umformulierungen nein', () => {
  assert.ok(plausibleFix('Wir treffen uns am Diens tag in Berlin', 'Wir treffen uns am Dienstag in Berlin.'));
  assert.ok(!plausibleFix('Das Budget liegt bei 200.000 Euro.', 'Das Budget liegt bei 200.000 Euro.'));
  assert.ok(!plausibleFix('Ja.', 'Ja, das sehe ich genauso, wir sollten das Budget erhöhen.'));
  assert.ok(!plausibleFix('Der Haushalt wird morgen beschlossen.', 'Morgen soll das Budget verabschiedet werden.'));
  const task = { kind: 'check', lines: [{ id: 's1', speaker: 'A', text: 'Die Kuber Netes Cluster laufen.' }, { id: 's2', speaker: 'B', text: 'Gut so.' }] } as Task;
  const fixes = parseCheck(task, '1: Die Kubernetes-Cluster laufen.\n2: Gut so.\nZusatz: bla');
  assert.deepEqual(fixes, [{ seg: 's1', before: 'Die Kuber Netes Cluster laufen.', text: 'Die Kubernetes-Cluster laufen.' }]);
  assert.equal(answerFactor(task, '1: x'), 0.5);
  assert.equal(answerFactor({ kind: 'block' } as Task, 'ok'), 0.2);
});

test('Halluzinationen senken die geschätzte Qualität', () => {
  const input = '[09:00] Anna: Der Haushalt für das nächste Jahr steigt um zehn Prozent. Ben übernimmt die Planung.';
  const task = { kind: 'block', parts: [{ title: 'TOP 1', text: input }] } as Task;
  const good = '- Haushalt für das nächste Jahr steigt um zehn Prozent\n- Ben übernimmt die Planung';
  const bad = '- Die Übersetzungsstrategie analysiert verschiedene Überschriften\n- Offene Antworten erläutern Problemläufe';
  assert.ok(grounding(input, good) > 0.8);
  assert.ok(grounding(input, bad) < 0.2);
  assert.equal(answerFactor(task, good), 1);
  assert.ok(answerFactor(task, bad) <= 0.4);
});

test('Wiederholungsschleifen werden erkannt und entfernt', () => {
  const loop = 'Eine Übersicht ist eine Art von Text. '.repeat(20);
  assert.ok(repetition(loop) > 0.9);
  assert.equal(cleanSummary(loop), 'Eine Übersicht ist eine Art von Text.');
  assert.ok(answerFactor({ kind: 'all' } as Task, `### Überblick\n- ${loop}`) < 0.5);
  assert.equal(repetition('- Haushalt besprochen.\n- Budget steigt.'), 0);
  assert.equal(cleanSummary('<think>hm</think>\n### Überblick\n- A.\n\n### Beschlüsse\n- keine'), '### Überblick\n- A.\n\n### Beschlüsse\n- keine');
});

test('Katalog und Modellwahl passen sich Gerät und Quelle an', () => {
  assert.equal(paramsB('onnx-community/Qwen2.5-1.5B-Instruct'), 1.5);
  assert.equal(paramsB('HuggingFaceTB/SmolLM2-360M-Instruct'), 0.36);
  assert.equal(paramsB('onnx-community/gemma-3-1b-it-ONNX'), 1);
  assert.equal(paramsB('onnx-community/Qwen3-0.6B-ONNX'), 0.6);
  assert.deepEqual(CATALOG.map((c) => modelQ(c.id)), [4, 5, 6, 10, 10, 15]);
  for (const c of CATALOG) assert.equal(paramsB(c.id), c.params, c.id);

  const cfg = { llmSources: ['hf', 'relay', 'local'], hfModels: CATALOG.map((c) => c.id), llmModels: ['onnx-community/Qwen2.5-0.5B-Instruct'] };
  assert.deepEqual(sources(cfg), ['hf', 'relay', 'local']);
  const all = modelsFor('hf', cfg);
  assert.equal(all.length, 6);
  assert.deepEqual(modelsFor('local', cfg).map((m) => m.id), ['onnx-community/Qwen2.5-0.5B-Instruct']);
  assert.equal(modelsFor('relay', { ...cfg, hfModels: ['onnx-community/Qwen3-0.6B-ONNX'] }).length, 1, 'nur vom Server freigegebene');

  const ipad = { webgpu: true, f16: true, mobile: true, cores: 6 };
  const ipadAlt = { webgpu: false, f16: false, mobile: true, cores: 6 };
  const pc = { webgpu: true, f16: true, mobile: false, cores: 16, memGB: 16 };
  const laptopCpu = { webgpu: false, f16: false, mobile: false, cores: 8, memGB: 8 };
  // iPad mit WebGPU: 1 Mrd. – Gemma (763 MB) statt Llama (1,09 GB).
  assert.equal(pickModel(all, ipad)?.id, 'onnx-community/gemma-3-1b-it-ONNX');
  // iPad: nie automatisch WebGPU (GPU-Speicher, Whisper), Budget 0,5 Mrd.
  assert.equal(pickModel(all, { ...ipad, ios: true })?.id, 'onnx-community/Qwen2.5-0.5B-Instruct');
  assert.equal(pickModel(all, ipadAlt)?.id, 'onnx-community/Qwen2.5-0.5B-Instruct');
  // Android-Tablet mit kleinem GPU-Puffer → WASM
  assert.equal(pickModel(all, { ...ipad, maxBufMB: 256 })?.id, 'onnx-community/Qwen2.5-0.5B-Instruct');
  assert.equal(pickModel(all, pc)?.id, 'onnx-community/Qwen2.5-1.5B-Instruct');
  assert.equal(pickModel(all, laptopCpu)?.id, 'onnx-community/gemma-3-1b-it-ONNX');
  assert.ok(budgetB(ipadAlt) < budgetB(pc));
  const big = [{ id: 'x/Big-7B', params: 7, webgpu: { mb: 4000 }, wasm: { mb: 5000 } }];
  assert.equal(pickModel(big, ipad)?.id, 'x/Big-7B', 'notfalls das kleinste vorhandene');
});
