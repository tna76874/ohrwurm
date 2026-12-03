// Hülle um den LLM-Worker: Laden, Fortschritt, Tempo messen, Anfragen abbrechen.
import { modelTicket } from '../auth';
import type { CatalogEntry, Source } from './catalog';
import type { Prompt } from './prompts';

export interface EngineState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  model?: string;
  device?: string;
  progress?: number;
  message?: string;
  /** Gleitender Mittelwert der Erzeugungsgeschwindigkeit (Tokens/s). */
  tps: number;
}

export interface GenResult {
  text: string;
  tokens: number;
  ms: number;
  aborted: boolean;
}

export class Engine {
  state: EngineState = { phase: 'idle', tps: 0 };
  private worker?: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: GenResult) => void; reject: (e: Error) => void }>();
  private files = new Map<string, { loaded: number; total: number }>();
  private listeners = new Set<(s: EngineState) => void>();
  private key = '';
  /** Ersatzweg, falls das Laden scheitert (z. B. Hugging Face direkt → über den Relay). */
  private retry?: () => void;

  onState(f: (s: EngineState) => void): () => void {
    this.listeners.add(f);
    f(this.state);
    return () => this.listeners.delete(f);
  }

  private set(p: Partial<EngineState>) {
    this.state = { ...this.state, ...p };
    this.listeners.forEach((f) => f(this.state));
  }

  /**
   * Lädt das Modell. Scheitert das direkte Laden von Hugging Face (Netz gesperrt,
   * Bot-Prüfung, …) und ist `fallback` gesetzt, geht es automatisch über diesen Weg weiter.
   */
  load(entry: CatalogEntry | undefined, device: 'auto' | 'webgpu' | 'wasm', source: Source, hfBase: string, fallback?: Source) {
    const model = entry?.id ?? '';
    const key = `${model}|${device}|${source}`;
    if (!entry || (key === this.key && this.state.phase !== 'error')) return;
    this.unload();
    this.key = key;
    this.retry =
      fallback && fallback !== source
        ? () => {
            this.load(entry, device, fallback, hfBase);
            this.set({ message: `${source === 'hf' ? 'Hugging Face direkt' : source} nicht erreichbar – lade über den Server` });
          }
        : undefined;
    const w = new Worker(new URL('./llm.worker.ts', import.meta.url), { type: 'module' });
    this.worker = w;
    w.onmessage = (e: MessageEvent) => this.onMessage(e.data as Record<string, unknown>);
    w.onerror = (e) => this.fail(e.message || 'Fehler im KI-Worker');
    this.set({ phase: 'loading', model, device: undefined, progress: 0, message: undefined, tps: 0 });
    // Über den Server (Relay/lokal) nur mit Download-Ticket (angemeldet).
    const ticket = source === 'hf' ? Promise.resolve() : modelTicket();
    ticket.then(
      () => this.worker === w && w.postMessage({ type: 'load', entry, device, source, hfBase }),
      (e: Error) => this.worker === w && this.fail(e.message),
    );
  }

  private fail(message: string) {
    const retry = this.state.phase === 'loading' ? this.retry : undefined;
    this.retry = undefined;
    if (retry) {
      console.warn(`KI-Modell: ${message} – versuche Ersatzweg`);
      retry();
      return;
    }
    if (this.state.phase === 'loading') {
      // Halb geladenes Modell sofort freigeben – sonst fehlt der Speicher z. B. Whisper.
      this.worker?.terminate();
      this.worker = undefined;
      this.key = '';
    }
    this.set({ phase: 'error', message });
  }

  unload() {
    this.worker?.terminate();
    this.worker = undefined;
    this.key = '';
    this.pending.forEach((p) => p.reject(new Error('KI-Modell entladen')));
    this.pending.clear();
    this.files.clear();
    if (this.state.phase !== 'idle') this.set({ phase: 'idle', progress: undefined, message: undefined, tps: 0 });
  }

  private onMessage(m: Record<string, unknown>) {
    switch (m.type) {
      case 'progress': {
        if (m.status === 'fallback') {
          this.set({ message: 'WebGPU nicht nutzbar – weiter mit WASM' });
          return;
        }
        if (typeof m.file === 'string' && typeof m.total === 'number' && m.total > 0) {
          this.files.set(m.file, { loaded: Number(m.loaded) || 0, total: m.total });
          let loaded = 0;
          let total = 0;
          this.files.forEach((f) => ((loaded += f.loaded), (total += f.total)));
          this.set({ progress: total ? loaded / total : 0 });
        }
        return;
      }
      case 'ready':
        this.retry = undefined;
        this.set({ phase: 'ready', device: String(m.device), progress: 1, message: undefined, tps: Number(m.tps) || 1 });
        return;
      case 'result': {
        const p = this.pending.get(Number(m.id));
        this.pending.delete(Number(m.id));
        const r: GenResult = { text: String(m.text ?? ''), tokens: Number(m.tokens) || 0, ms: Number(m.ms) || 0, aborted: m.aborted === true };
        // Tempo nur aus nennenswerten Läufen schätzen (enthält Vorlauf/Prefill – realistisch für die Planung).
        if (!r.aborted && r.tokens >= 8 && r.ms > 0) {
          const tps = r.tokens / (r.ms / 1000);
          this.set({ tps: this.state.tps ? this.state.tps * 0.7 + tps * 0.3 : tps });
        }
        p?.resolve(r);
        return;
      }
      case 'error':
        // (Ladefehler ohne id; Fehler einzelner Anfragen mit id)
        if (m.id != null) {
          const p = this.pending.get(Number(m.id));
          this.pending.delete(Number(m.id));
          p?.reject(new Error(String(m.message)));
        } else this.fail(String(m.message));
    }
  }

  get ready(): boolean {
    return this.state.phase === 'ready';
  }

  /** Startet eine Erzeugung; abort() bricht sie ab (Ergebnis kommt mit aborted=true). */
  generate(prompt: Prompt): { result: Promise<GenResult>; abort: () => void } {
    if (!this.worker || this.state.phase !== 'ready') {
      return { result: Promise.reject(new Error('Kein KI-Modell geladen')), abort: () => undefined };
    }
    const id = this.nextId++;
    const w = this.worker;
    const result = new Promise<GenResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ type: 'generate', id, ...prompt });
    });
    return { result, abort: () => w.postMessage({ type: 'abort', id }) };
  }
}
