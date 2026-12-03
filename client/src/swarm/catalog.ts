// Textmodelle, die im Browser laufen (transformers.js, ONNX). Für jedes Modell
// eine Variante für WebGPU (q4f16, braucht fp16-Shader) und eine für WASM (CPU).
// Größen laut Hugging Face; „Stärke“ = 10 je Mrd. Parameter (siehe modelQ).
import { paramsB } from './models';

export type Source = 'hf' | 'relay' | 'local';

export interface Variant {
  dtype: 'q4f16' | 'q4' | 'q8' | 'int8';
  /** Download-Größe in MB. */
  mb: number;
  /** Anzahl externer Gewichtsdateien (*.onnx_data), 0 = keine. */
  external: number;
}

export interface CatalogEntry {
  id: string;
  label: string;
  params: number;
  webgpu: Variant;
  wasm: Variant;
  note?: string;
  /** Qwen3: Denkmodus abschalten (spart Tokens, die niemand liest). */
  noThink?: boolean;
}

export const CATALOG: CatalogEntry[] = [
  {
    id: 'HuggingFaceTB/SmolLM2-360M-Instruct',
    label: 'SmolLM2 360M',
    params: 0.36,
    webgpu: { dtype: 'q4f16', mb: 273, external: 0 },
    wasm: { dtype: 'q8', mb: 365, external: 0 },
    note: 'sehr klein und schnell, Deutsch nur mäßig',
  },
  {
    id: 'onnx-community/Qwen2.5-0.5B-Instruct',
    label: 'Qwen2.5 0.5B',
    params: 0.5,
    webgpu: { dtype: 'q4f16', mb: 483, external: 0 },
    // q8 (model_quantized) ist bei Qwen2.5 kaputt – das Modell „sieht“ die Eingabe nicht.
    wasm: { dtype: 'q4', mb: 786, external: 0 },
    note: 'Standard für Tablets und Handys',
  },
  {
    id: 'onnx-community/Qwen3-0.6B-ONNX',
    label: 'Qwen3 0.6B',
    params: 0.6,
    webgpu: { dtype: 'q4f16', mb: 570, external: 0 },
    wasm: { dtype: 'q8', mb: 618, external: 0 },
    noThink: true,
  },
  {
    id: 'onnx-community/gemma-3-1b-it-ONNX',
    label: 'Gemma 3 1B',
    params: 1,
    webgpu: { dtype: 'q4f16', mb: 763, external: 1 },
    wasm: { dtype: 'int8', mb: 1001, external: 0 },
    note: 'gutes Deutsch für die Größe',
  },
  {
    id: 'onnx-community/Llama-3.2-1B-Instruct-ONNX',
    label: 'Llama 3.2 1B',
    params: 1,
    webgpu: { dtype: 'q4f16', mb: 1090, external: 1 },
    wasm: { dtype: 'q8', mb: 1237, external: 0 },
  },
  {
    id: 'onnx-community/Qwen2.5-1.5B-Instruct',
    label: 'Qwen2.5 1.5B',
    params: 1.5,
    webgpu: { dtype: 'q4f16', mb: 1222, external: 0 },
    wasm: { dtype: 'q4', mb: 1788, external: 0 },
    note: 'für Rechner mit WebGPU',
  },
];

/** Eintrag für ein Modell, das nur lokal auf dem Server liegt (nicht im Katalog). */
function localEntry(id: string): CatalogEntry {
  const known = CATALOG.find((c) => c.id === id);
  if (known) return known;
  const p = paramsB(id);
  return {
    id,
    label: id.split('/').pop() ?? id,
    params: p,
    webgpu: { dtype: 'q4f16', mb: Math.round(p * 1000), external: 0 },
    wasm: { dtype: 'q8', mb: Math.round(p * 1050), external: 0 },
  };
}

export interface SourceConfig {
  llmSources?: string[];
  hfModels?: string[];
  llmModels?: string[];
}

/** Erlaubte Quellen in der Reihenfolge des Servers (erste = Standard). */
export function sources(cfg: SourceConfig): Source[] {
  return (cfg.llmSources ?? ['local']).filter((s): s is Source => s === 'hf' || s === 'relay' || s === 'local');
}

/** Welche Modelle gibt es aus dieser Quelle? */
export function modelsFor(source: Source, cfg: SourceConfig): CatalogEntry[] {
  if (source === 'local') return (cfg.llmModels ?? []).map(localEntry);
  const allowed = new Set(cfg.hfModels ?? []);
  return CATALOG.filter((c) => allowed.has(c.id));
}

export const SOURCE_LABEL: Record<Source, string> = {
  hf: 'direkt von Hugging Face',
  relay: 'über den Server (gemeinsamer Puffer)',
  local: 'vom Server (vorab abgelegt)',
};
