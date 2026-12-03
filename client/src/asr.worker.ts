// Spracherkennung im Web Worker: Whisper über transformers.js (WebGPU oder WASM).
// Modelle und ONNX-Runtime kommen ausschließlich vom eigenen Server.
import { env, pipeline } from '@huggingface/transformers';

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = '/models/';
env.useBrowserCache = true;
const onnx = (env.backends as unknown as { onnx?: { wasm?: { wasmPaths?: string } } }).onnx;
if (onnx?.wasm) onnx.wasm.wasmPaths = `${self.location.origin}/ort/`;

type Device = 'webgpu' | 'wasm';
type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>;

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let asr: Asr | null = null;
let ready: Promise<void> | null = null;
let language: string | undefined = 'de';
let chain: Promise<void> = Promise.resolve();

/** WebGPU vorhanden? Und kann es fp16 (shader-f16)? */
async function gpuInfo(): Promise<{ ok: boolean; f16: boolean }> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
    const a = gpu ? await gpu.requestAdapter() : null;
    return { ok: !!a, f16: !!a?.features.has('shader-f16') };
  } catch {
    return { ok: false, f16: false };
  }
}

const large = (model: string) => /whisper-large/.test(model);

/**
 * Genauigkeit je Gerät:
 * - WebGPU mit fp16: Decoder in fp16 (früher 4 Bit – merklich ungenauer); large-v3-turbo komplett fp16.
 * - WebGPU ohne fp16: Encoder fp32, Decoder 4 Bit (8 Bit läuft auf WebGPU großteils auf der CPU).
 * - WASM: 8 Bit.
 * `lite`: Rückfall auf die alten Dateien, falls der Server die fp16-Dateien (noch) nicht hat.
 */
function dtypeFor(model: string, device: Device, f16: boolean, lite: boolean) {
  if (large(model)) {
    if (device !== 'webgpu' || !f16) throw new Error('whisper-large-v3-turbo braucht eine Grafikkarte mit WebGPU (fp16) – bitte ein kleineres Modell wählen.');
    return { encoder_model: 'fp16', decoder_model_merged: 'fp16' };
  }
  if (device === 'webgpu') return { encoder_model: 'fp32', decoder_model_merged: f16 && !lite ? 'fp16' : 'q4' };
  return { encoder_model: 'q8', decoder_model_merged: 'q8' };
}

let f16 = false;

async function create(model: string, device: Device, lite = false): Promise<Asr> {
  const dtype = dtypeFor(model, device, f16, lite);
  const make = pipeline as unknown as (task: string, model: string, opts: Record<string, unknown>) => Promise<Asr>;
  return make('automatic-speech-recognition', model, {
    device,
    dtype,
    progress_callback: (p: { status?: string; file?: string; loaded?: number; total?: number }) =>
      post({ type: 'progress', status: p.status, file: p.file, loaded: p.loaded, total: p.total }),
  });
}

async function load(model: string, device: 'auto' | Device, lang: string) {
  language = lang === 'auto' ? undefined : lang;
  const g = await gpuInfo();
  f16 = g.f16;
  let dev: Device = device === 'auto' ? (g.ok ? 'webgpu' : 'wasm') : device;
  try {
    try {
      asr = await create(model, dev);
    } catch (e) {
      // fp16-Decoder fehlt auf dem Server (ältere Installation)? Dann die bisherige Variante.
      if (dev !== 'webgpu' || !f16 || large(model)) throw e;
      console.warn('Whisper: fp16-Decoder nicht ladbar, nehme 4 Bit', e);
      asr = await create(model, dev, true);
    }
  } catch (e) {
    if (dev !== 'webgpu' || large(model)) throw e;
    post({ type: 'progress', status: 'fallback' });
    dev = 'wasm';
    asr = await create(model, dev);
  }
  post({ type: 'ready', device: dev, model });
}

self.onmessage = (e: MessageEvent) => {
  const m = e.data as { type: string; id?: number; model?: string; device?: 'auto' | Device; language?: string; audio?: Float32Array };
  if (m.type === 'load') {
    ready = load(m.model!, m.device ?? 'auto', m.language ?? 'de');
    ready.catch((err: unknown) => post({ type: 'error', message: String((err as Error)?.message ?? err) }));
    return;
  }
  if (m.type === 'transcribe') {
    // Seriell abarbeiten: eine ONNX-Session verträgt keine parallelen Läufe.
    chain = chain.then(async () => {
      try {
        await ready;
        if (!asr) throw new Error('Modell nicht geladen');
        const out = await asr(m.audio!, { language, task: 'transcribe' });
        const text = Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text;
        post({ type: 'result', id: m.id, text: String(text ?? '') });
      } catch (err) {
        post({ type: 'error', id: m.id, message: String((err as Error)?.message ?? err) });
      }
    });
  }
};
