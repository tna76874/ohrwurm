// Textmodell im Web Worker: transformers.js (WebGPU oder WASM), genau wie Whisper.
// Die ONNX-Runtime kommt vom eigenen Server; die Modelldateien je nach Quelle
// direkt von Hugging Face, über den Relay (gemeinsamer Puffer, nur mit
// Download-Ticket) oder aus dem lokalen Modellordner des Servers.
// Einmal geladen, liegen sie im Browser-Cache.
import { env, InterruptableStoppingCriteria, pipeline } from '@huggingface/transformers';
import type { CatalogEntry, Source, Variant } from './catalog';

env.useBrowserCache = true;
const onnx = (env.backends as unknown as { onnx?: { wasm?: { wasmPaths?: string } } }).onnx;
if (onnx?.wasm) onnx.wasm.wasmPaths = `${self.location.origin}/ort/`;

type Device = 'webgpu' | 'wasm';
type Msg = { role: string; content: string };
type Gen = ((input: Msg[] | string, opts: Record<string, unknown>) => Promise<{ generated_text: string | Msg[] }[]>) & {
  tokenizer: { encode(text: string): number[]; apply_chat_template(m: Msg[], o: Record<string, unknown>): string };
};

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let gen: Gen | null = null;
let ready: Promise<void> | null = null;
let chain: Promise<void> = Promise.resolve();
let stopper: InterruptableStoppingCriteria | null = null;
let current: number | null = null;

/** WebGPU nur mit fp16-Shadern: Die q4f16-Gewichte brauchen sie. Sonst WASM (q8). */
async function webgpuF16(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
    const a = gpu ? await gpu.requestAdapter() : null;
    return !!a && a.features.has('shader-f16');
  } catch {
    return false;
  }
}

function useSource(source: Source, hfBase: string) {
  if (source === 'local') {
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = '/models/';
  } else {
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.remoteHost = source === 'relay' ? `${self.location.origin}/hf/` : `${hfBase.replace(/\/+$/, '')}/`;
    env.remotePathTemplate = '{model}/resolve/{revision}/';
  }
}

let noThink = false;

async function create(entry: CatalogEntry, device: Device): Promise<Gen> {
  const make = pipeline as unknown as (task: string, model: string, opts: Record<string, unknown>) => Promise<Gen>;
  const v: Variant = device === 'webgpu' ? entry.webgpu : entry.wasm;
  return make('text-generation', entry.id, {
    device,
    dtype: v.dtype,
    // Explizit, damit die Angabe in config.json (gilt dort oft für alle Varianten) nicht greift.
    use_external_data_format: v.external || false,
    progress_callback: (p: { status?: string; file?: string; loaded?: number; total?: number }) =>
      post({ type: 'progress', status: p.status, file: p.file, loaded: p.loaded, total: p.total }),
  });
}

async function load(entry: CatalogEntry, device: 'auto' | Device, source: Source, hfBase: string) {
  useSource(source, hfBase);
  noThink = entry.noThink === true;
  const model = entry.id;
  let dev: Device = device === 'auto' ? ((await webgpuF16()) ? 'webgpu' : 'wasm') : device;
  try {
    gen = await create(entry, dev);
  } catch (e) {
    if (dev !== 'webgpu') throw e;
    post({ type: 'progress', status: 'fallback' });
    dev = 'wasm';
    gen = await create(entry, dev);
  }
  // Kurzer Aufwärmlauf: kompiliert Shader und liefert eine erste Tempo-Schätzung.
  const t0 = performance.now();
  await gen(prep([{ role: 'user', content: 'Sag Hallo.' }]), { max_new_tokens: 8, do_sample: false, add_special_tokens: false, return_full_text: false });
  post({ type: 'ready', device: dev, model, tps: 8 / ((performance.now() - t0) / 1000) });
}

/**
 * Chat-Vorlage selbst anwenden: Nur so lässt sich bei Qwen3 der Denkmodus
 * zuverlässig abschalten (enable_thinking=false) – „/no_think“ allein ignoriert
 * das kleine Modell gern und denkt dann seitenlang auf Englisch.
 */
function prep(messages: Msg[]): string {
  return gen!.tokenizer.apply_chat_template(messages, { tokenize: false, add_generation_prompt: true, enable_thinking: !noThink ? undefined : false });
}

function lastText(out: { generated_text: string | Msg[] }[]): string {
  const g = out?.[0]?.generated_text;
  if (Array.isArray(g)) return String(g[g.length - 1]?.content ?? '');
  return String(g ?? '');
}

self.onmessage = (e: MessageEvent) => {
  const m = e.data as {
    type: string;
    id?: number;
    entry?: CatalogEntry;
    source?: Source;
    hfBase?: string;
    device?: 'auto' | Device;
    messages?: Msg[];
    maxTokens?: number;
    repetitionPenalty?: number;
    noRepeatNgram?: number;
  };
  if (m.type === 'load') {
    ready = load(m.entry!, m.device ?? 'auto', m.source ?? 'local', m.hfBase ?? 'https://huggingface.co');
    ready.catch((err: unknown) => post({ type: 'error', message: String((err as Error)?.message ?? err) }));
    return;
  }
  if (m.type === 'abort') {
    if (current === m.id) stopper?.interrupt();
    return;
  }
  if (m.type === 'generate') {
    // Seriell: eine ONNX-Session verträgt keine parallelen Läufe.
    chain = chain.then(async () => {
      try {
        await ready;
        if (!gen) throw new Error('Modell nicht geladen');
        stopper = new InterruptableStoppingCriteria();
        current = m.id!;
        const t0 = performance.now();
        const out = await gen(prep(m.messages!), {
          max_new_tokens: m.maxTokens ?? 256,
          do_sample: false, add_special_tokens: false, return_full_text: false,
          stopping_criteria: stopper,
          ...(m.repetitionPenalty ? { repetition_penalty: m.repetitionPenalty } : {}),
          ...(m.noRepeatNgram ? { no_repeat_ngram_size: m.noRepeatNgram } : {}),
        });
        const text = lastText(out);
        const tokens = gen.tokenizer.encode(text).length;
        post({ type: 'result', id: m.id, text, tokens, ms: performance.now() - t0, aborted: stopper.interrupted });
      } catch (err) {
        post({ type: 'error', id: m.id, message: String((err as Error)?.message ?? err) });
      } finally {
        current = null;
      }
    });
  }
};
