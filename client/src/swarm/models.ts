// Welches Textmodell passt zu diesem Gerät? Tablets und Handys bekommen ein
// kleines, Rechner mit WebGPU und viel Speicher ein größeres.

export interface DeviceCaps {
  webgpu: boolean;
  /** WebGPU mit fp16-Shadern (nötig für die q4f16-Gewichte). */
  f16: boolean;
  /** navigator.deviceMemory in GB (nur Chromium; Safari meldet nichts). */
  memGB?: number;
  mobile: boolean;
  /** iPhone/iPad: Safari hat enge GPU-Speichergrenzen, ein Absturz reißt auch Whisper mit. */
  ios?: boolean;
  /** Größter GPU-Puffer laut Adapter (MB). */
  maxBufMB?: number;
  cores: number;
}

/** Parametergröße in Milliarden aus dem Modellnamen („Qwen2.5-0.5B-Instruct“ → 0.5). */
export function paramsB(model: string): number {
  const name = model.split('/').pop() ?? model;
  const m = /(\d+(?:\.\d+)?)\s*([BM])(?![a-z])/i.exec(name);
  if (!m) return 1;
  return Number(m[1]) / (m[2].toUpperCase() === 'M' ? 1000 : 1);
}

/**
 * Stärke eines Modells als grobe Qualitätsstufe (10 je Mrd. Parameter,
 * mindestens 1). Damit lässt sich abschätzen, wann ein anderes Modell im Netz
 * ein Ergebnis sinnvoll nachbessern kann.
 */
export function modelQ(model: string): number {
  return Math.max(1, Math.round(paramsB(model) * 10));
}

/** Größtes Modell (Mrd. Parameter), das dieses Gerät flüssig im Browser rechnen kann. */
export function budgetB(c: DeviceCaps): number {
  const gpu = usesWebgpu(c);
  if (c.mobile) return gpu ? 1.0 : 0.5;
  if (gpu && (c.memGB ?? 8) >= 8) return 2.0;
  if (gpu) return 1.0;
  return c.cores >= 8 && (c.memGB ?? 4) >= 8 ? 1.0 : 0.6;
}

/** Läuft auf diesem Gerät die WebGPU-Variante (q4f16) oder die WASM-Variante? */
export const usesWebgpu = (c: DeviceCaps, device: 'auto' | 'webgpu' | 'wasm' = 'auto') => device === 'webgpu' || (device === 'auto' && gpuFit(c));

/**
 * WebGPU fürs Textmodell nur, wenn die GPU große Puffer erlaubt (Einbettungs-Matrizen
 * sind > 256 MB) – und nie automatisch auf iPhone/iPad: Dort teilt sich das Modell den
 * knappen GPU-Speicher mit Whisper; stürzt der GPU-Prozess ab, steht auch die Aufnahme.
 */
const gpuFit = (c: DeviceCaps) => c.webgpu && c.f16 && !c.ios && (c.maxBufMB ?? 1024) >= 1024;

export interface Sized {
  id: string;
  params: number;
  webgpu: { mb: number };
  wasm: { mb: number };
}

/**
 * Größtes Modell innerhalb des Geräte-Budgets; bei gleicher Größe das mit dem
 * kleineren Download. Passt keins, das kleinste.
 */
export function pickModel<T extends Sized>(models: T[], c: DeviceCaps): T | undefined {
  if (!models.length) return undefined;
  const gpu = usesWebgpu(c);
  const mb = (m: T) => (gpu ? m.webgpu.mb : m.wasm.mb);
  const sorted = [...models].sort((a, b) => a.params - b.params || mb(b) - mb(a));
  const fit = sorted.filter((m) => m.params <= budgetB(c));
  return fit.length ? fit[fit.length - 1] : sorted[0];
}

export async function detectCaps(): Promise<DeviceCaps> {
  const nav = navigator as unknown as {
    gpu?: { requestAdapter(): Promise<{ features: Set<string>; limits?: { maxBufferSize?: number } } | null> };
    deviceMemory?: number;
    maxTouchPoints?: number;
  };
  let webgpu = false;
  let f16 = false;
  let maxBufMB: number | undefined;
  try {
    const a = nav.gpu ? await nav.gpu.requestAdapter() : null;
    webgpu = !!a;
    f16 = !!a?.features.has('shader-f16');
    if (a?.limits?.maxBufferSize) maxBufMB = Math.round(a.limits.maxBufferSize / 2 ** 20);
  } catch {
    /* kein WebGPU */
  }
  const ua = navigator.userAgent;
  // iPadOS meldet sich als „Macintosh“, hat aber einen Touchscreen.
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
  const mobile = ios || /Android|Mobile/.test(ua);
  return { webgpu, f16, memGB: nav.deviceMemory, mobile, ios, maxBufMB, cores: navigator.hardwareConcurrency || 4 };
}
