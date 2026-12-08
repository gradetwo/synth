/**
 * Audio graph + WASM lifecycle.
 *
 * Graph:  SynthWorkletNode -> masterGain -> analyser -> destination
 *
 * Browser compatibility notes:
 *  - The `AudioContext` is created and resumed *synchronously inside the user
 *    gesture*. Safari refuses to start a context that was only resumed after an
 *    `await`.
 *  - The WASM bytes are shipped to the worklet as a structured-cloneable
 *    `ArrayBuffer` and instantiated inside the worklet. Passing a
 *    `WebAssembly.Module` through `processorOptions` is not reliable on Safari.
 *  - Two WASM builds are shipped; SIMD is feature-detected at runtime so older
 *    Safari (pre-16.4) falls back to the scalar core.
 */

import simdWasmUrl from '@/generated/synth_core.wasm?url';
import scalarWasmUrl from '@/generated/synth_core_scalar.wasm?url';
import { settleWithin } from './settle';
// The readable processor (`src/audio/worklet-processor.js`) stays the single
// source of truth; what ships is the build's minified copy of it, so the visitor
// does not download the source's ~12 KB of comments. `scripts/worklet-min.ts`
// generates the file before this import is resolved.
import processorUrl from '@/generated/worklet-processor.min.js?url';
import { recoverFromStaleBuild } from '@/pwa/register';
import { fetchCoreBytes } from './wasmFetch';
import { t } from '@/i18n';
import {
  DISCRETE_PARAMS,
  MAX_ROUTES,
  PARAM_NAMES,
  type ModRoute,
  type ParamId,
  type SynthState,
  clamp,
} from './params';

export interface AnalysisFrame {
  spectrum: Float32Array;
  peakL: number;
  peakR: number;
  voices: number;
  violations: number;
  /** True-peak estimate since the previous frame (linear, 1.0 = 0 dBFS). */
  truePeak: number;
  /** Short-term output RMS (linear). */
  loudness: number;
  /** Limiter gain reduction, 1.0 = none. */
  limit: number;
  /** Share of the render-quantum budget the DSP used (0.42 = 42%). */
  load: number;
}

type AnalysisListener = (frame: AnalysisFrame) => void;

/** Verdict from the DSP on an imported single-cycle waveform. */
/** Layer / split routing between the two instances. */
export interface InstanceRoute {
  /** 0 = single (instance A only), 1 = layer, 2 = split. */
  mode: number;
  splitNote: number;
  aLo: number;
  aHi: number;
  bLo: number;
  bHi: number;
}

export const SINGLE_INSTANCE: InstanceRoute = { mode: 0, splitNote: 60, aLo: 0, aHi: 1, bLo: 0, bHi: 1 };

export interface WavetableResult {
  ok: boolean;
  /** 0 = ok, 1 = too short, 2 = silent, 3 = not finite, -1 = old core. */
  code: number;
}

/** Minimal module that uses a v128 op — the canonical SIMD feature probe. */
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15,
  253, 98, 11,
]);

export function detectSimd(): boolean {
  try {
    return WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

/**
 * Absolute frame for a wall-clock timestamp, on the context's clock.
 *
 * A MIDI event's `receivedTime` (and a pointer event's `timeStamp`) lives on the `performance.now()`
 * clock, while the audio worklet counts frames on the context clock. This bridges the two: the
 * frame at which the event happened, so a bend can be scheduled at the same frame a note would
 * land on. Pure, so tests can pin the arithmetic without a context.
 *
 * `undefined` when any input is not a finite number — an event with no timestamp, or a context
 * that has not started, names no frame, and the caller then takes the immediate path instead of
 * scheduling a bend at a frame it invented.
 */
export function frameAtTimestamp(
  timestampMs: number | undefined,
  currentTimeSec: number,
  sampleRate: number,
  nowMs: number,
): number | undefined {
  if (timestampMs === undefined) return undefined;
  if (
    !Number.isFinite(timestampMs) ||
    !Number.isFinite(currentTimeSec) ||
    !Number.isFinite(sampleRate) ||
    !Number.isFinite(nowMs)
  ) {
    return undefined;
  }
  return Math.round((currentTimeSec + (timestampMs - nowMs) / 1000) * sampleRate);
}

export type EngineStatus = 'idle' | 'loading' | 'running' | 'suspended' | 'error';

export interface EngineDiagnostics {
  simd: boolean;
  wasm: 'simd' | 'scalar' | 'none';
  /** True when the core was compiled while it was still downloading (P0.6). */
  streamed: boolean;
  contextState: string;
  sampleRate: number;
  polyphony: number;
  userAgent: string;
}

export class AudioEngine {
  /** Set once the worklet has answered `ready`; messages sent earlier are lost. */
  private wasmReady = false;
  /** The cycle to (re)send as soon as the core is ready. */
  private pendingCycle: Float32Array | null = null;
  private deferredImports: ((result: WavetableResult) => void)[] = [];
  private importWaiters = new Map<number, (result: WavetableResult) => void>();
  private importSeq = 0;
  /** Same deferred-send dance as the wavetable, for the impulse response. */
  private pendingIr: Float32Array | null = null;
  private deferredIrs: ((result: WavetableResult) => void)[] = [];
  /** …and for the sample, which also carries the rate it was recorded at. */
  private pendingSample: { samples: Float32Array; rate: number } | null = null;
  private deferredSamples: ((result: WavetableResult) => void)[] = [];
  /**
   * Notes pressed before the core answered `ready`, keyed by MIDI note.
   * Port messages sent that early are lost (see `wasmReady`), so a key held
   * through startup used to stay silent until it was pressed again; these
   * are replayed on `ready` and dropped by a matching `noteOff`.
   */
  private pendingNotes = new Map<number, { velocity: number; pan: number }>();

  ctx: AudioContext | null = null;
  node: AudioWorkletNode | null = null;
  analyser: AnalyserNode | null = null;
  masterGain: GainNode | null = null;

  status: EngineStatus = 'idle';
  error: string | null = null;
  sampleRate = 48000;
  /** Current polyphony cap after automatic load shedding (starts at 16). */
  polyphony = 16;
  simdSupported = detectSimd();
  wasmVariant: 'simd' | 'scalar' | 'none' = 'none';

  private loadPromise: Promise<void> | null = null;
  private listeners = new Set<AnalysisListener>();
  private statusListeners = new Set<() => void>();
  private polyphonyListeners = new Set<(value: number, reason: string) => void>();
  private preloadPromise: Promise<void> | null = null;
  private preloaded: { variant: 'simd' | 'scalar'; bytes: ArrayBuffer } | null = null;
  private workletRegistered = false;
  private timeBuffer = new Float32Array(1024);
  /** Whether the last core fetch compiled while streaming (diagnostics). */
  private lastCoreStreamed = false;
  /** The routing in force, sent to every new worklet (and the offline render). */
  private instanceRoute: InstanceRoute = { ...SINGLE_INSTANCE };

  onAnalysis(fn: AnalysisListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: () => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onPolyphony(fn: (value: number, reason: string) => void): () => void {
    this.polyphonyListeners.add(fn);
    return () => this.polyphonyListeners.delete(fn);
  }

  diagnostics(): EngineDiagnostics {
    return {
      simd: this.simdSupported,
      wasm: this.wasmVariant,
      /** True when the core was compiled while it was still downloading. */
      streamed: this.lastCoreStreamed,
      contextState: this.ctx?.state ?? 'none',
      sampleRate: this.sampleRate,
      polyphony: this.polyphony,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a',
    };
  }

  private emitStatus() {
    for (const fn of this.statusListeners) fn();
  }

  private setStatus(status: EngineStatus, error: string | null = null) {
    this.status = status;
    this.error = error;
    this.emitStatus();
  }

  /**
   * Create the AudioContext. Must be called from a user gesture; it does no
   * awaiting so the gesture is still valid for `resume()`.
   */
  ensureContext(): AudioContext {
    if (this.ctx) return this.ctx;
    // iOS routes Web Audio through the "ambient" session by default, which the
    // hardware mute switch silences. `playback` keeps the synth audible on
    // iPhone/iPad (Safari 16.4+).
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) {
      try {
        session.type = 'playback';
      } catch {
        /* older Safari: the API exists but rejects the assignment */
      }
    }
    try {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
    } catch {
      this.ctx = new AudioContext();
    }
    this.sampleRate = this.ctx.sampleRate;
    this.ctx.onstatechange = () => {
      const state = this.ctx?.state as string | undefined;
      // A running *context* is not a started engine: `preload` creates the
      // context before any gesture, and Chrome may hand it back already running.
      // Trusting the context state alone made the app hide the start gate while
      // no AudioWorkletNode existed — silence, dead meters, and no way back in,
      // because nothing would build the graph and refreshing repeated it. Only a
      // built graph may call itself running.
      if (state === 'running') {
        if (this.node) this.setStatus('running');
      } else if (state === 'suspended' || state === 'interrupted') {
        // iOS reports `interrupted` during calls/Siri; treat it as suspended.
        this.setStatus(this.node ? 'suspended' : 'idle');
      }
    };
    return this.ctx;
  }

  /**
   * Full startup. Call directly from a click/tap handler: the context is
   * created and resumed before the first `await`.
   */
  async start(maxPolyphony = 16, routes?: ModRoute[]): Promise<void> {
    const ctx = this.ensureContext();
    const resume = ctx.state === 'running' ? Promise.resolve() : ctx.resume();
    try {
      await this.load(ctx, maxPolyphony, routes);
      // Bounded: Firefox can leave `resume()` pending forever for a context it
      // considers blocked, and a start button that never comes back is worse
      // than a suspended one that says so. Every later gesture tries again.
      await settleWithin(resume, RESUME_GRACE_MS);
      // iOS can re-suspend while the graph is being built; nudge it again.
      await settleWithin(this.resumeIfSuspended(), RESUME_GRACE_MS);
      if (ctx.state === 'running') this.setStatus('running');
      else this.setStatus('suspended');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus('error', message);
      // A boot failure is very likely a stale shell pointing at assets this
      // deployment no longer has (an old service worker or CDN copy). Clearing
      // the caches and reloading once is the only way out from inside the page.
      if (/404|fetch|validate|Failed to fetch|NetworkError/i.test(message)) {
        void recoverFromStaleBuild();
      }
      throw err;
    }
  }

  /** Load WASM + worklet and build the graph (no resume). */
  async init(maxPolyphony = 16, routes?: ModRoute[]): Promise<void> {
    await this.load(this.ensureContext(), maxPolyphony, routes);
  }

  /**
   * Warm everything the start gesture needs, in the background: the worklet
   * module can be registered on a suspended context, and the core can be
   * fetched and validated without a gesture. The first tap then only has to
   * resume the context and build the node, instead of paying for a download
   * and a compile in silence.
   */
  async preload(): Promise<void> {
    if (this.node || this.preloadPromise) {
      await this.preloadPromise;
      return;
    }
    this.preloadPromise = (async () => {
      const ctx = this.ensureContext();
      await ctx.audioWorklet.addModule(processorUrl);
      const simd = this.simdSupported;
      this.preloaded = await this.fetchCore(simd ? 'simd' : 'scalar');
    })().catch(() => undefined);
    return this.preloadPromise;
  }

  private async fetchCore(variant: 'simd' | 'scalar'): Promise<{ variant: 'simd' | 'scalar'; bytes: ArrayBuffer }> {
    const wasmUrl = variant === 'simd' ? simdWasmUrl : scalarWasmUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      // Streamed compile where the server and browser allow it: the worklet's
      // own compile of the same bytes then hits the engine's compile cache.
      const { bytes, streamed } = await fetchCoreBytes(wasmUrl, controller.signal);
      this.lastCoreStreamed = streamed;
      return { variant, bytes };
    } finally {
      clearTimeout(timer);
    }
  }

  private load(ctx: AudioContext, maxPolyphony: number, routes?: ModRoute[]): Promise<void> {
    if (this.node) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      this.setStatus('loading');
      try {
        // If a preload is in flight, wait for it before deciding to fetch:
        // its bytes are the ones to reuse, and fetching again while it is
        // pending would request the core twice. The preload is bounded by
        // the streaming-compile timeout, so this wait cannot hang.
        if (this.preloadPromise && !this.preloaded) {
          await this.preloadPromise;
        }
        const fetchBytes = async (simd: boolean) => {
          const wasmUrl = simd ? simdWasmUrl : scalarWasmUrl;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 20000);
          try {
            const response = await fetch(wasmUrl, { signal: controller.signal });
            if (!response.ok) throw new Error(t('err.wasmFetch', { status: response.status }));
            return await response.arrayBuffer();
          } finally {
            clearTimeout(timer);
          }
        };

        // Prefer the SIMD core, but never trust feature detection alone:
        // a browser can advertise SIMD while rejecting another instruction
        // the build uses. Validate the actual bytes and fall back if needed.
        let variant: 'simd' | 'scalar' = this.simdSupported ? 'simd' : 'scalar';
        let bytes =
          this.preloaded && this.preloaded.variant === variant
            ? this.preloaded.bytes
            : await fetchBytes(variant === 'simd');
        if (!WebAssembly.validate(bytes)) {
          if (variant === 'simd') {
            variant = 'scalar';
            bytes =
              this.preloaded && this.preloaded.variant === 'scalar'
                ? this.preloaded.bytes
                : await fetchBytes(false);
          }
          if (!WebAssembly.validate(bytes)) {
            throw new Error(t('err.wasmValidate'));
          }
        }
        this.wasmVariant = variant;

        // Already registered by `preload()` when it ran; adding twice throws.
        if (!this.workletRegistered) await ctx.audioWorklet.addModule(processorUrl);
        this.workletRegistered = true;

        const node = new AudioWorkletNode(ctx, 'gs1-synth-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: {
            wasmBytes: bytes,
            sampleRate: ctx.sampleRate,
            maxPolyphony,
            routes: routes?.map((r) => ({
              src: r.src,
              dst: r.dst,
              amount: r.amount,
              enabled: r.enabled,
            })),
            // The routing in force, so a restarted engine comes up layered or
            // split without waiting for the first message.
            instanceRoute: this.instanceRoute,
          },
        });
        this.node = node;

        const masterGain = ctx.createGain();
        masterGain.gain.value = 1;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0;
        this.masterGain = masterGain;
        this.analyser = analyser;

        node.connect(masterGain);
        masterGain.connect(analyser);
        analyser.connect(ctx.destination);

        node.port.onmessage = (event) => {
          const data = event.data;
          if (!data) return;
          if (data.type === 'analysis') {
            const frame: AnalysisFrame = {
              spectrum: data.spectrum as Float32Array,
              peakL: data.peakL as number,
              peakR: data.peakR as number,
              voices: data.voices as number,
              violations: data.violations as number,
              truePeak: (data.truePeak as number) ?? 0,
              loudness: (data.loudness as number) ?? 0,
              limit: (data.limit as number) ?? 1,
              load: (data.load as number) ?? 0,
            };
            for (const fn of this.listeners) fn(frame);
          } else if (data.type === 'ready') {
            // A cycle imported before the core finished instantiating would have
            // been dropped: send it now instead of losing the player's waveform.
            this.wasmReady = true;
            for (const [note, held] of this.pendingNotes) {
              this.noteOn(note, held.velocity, held.pan);
            }
            this.pendingNotes.clear();
            this.flushWavetable();
            this.flushIr();
            this.flushSample();
          } else if (data.type === 'wavetable') {
            const request = Number(data.request);
            const resolve = this.importWaiters.get(request);
            if (resolve) {
              this.importWaiters.delete(request);
              resolve({ ok: Number(data.code) === 0 && Boolean(data.has), code: Number(data.code) || 0 });
            }
          } else if (data.type === 'sample') {
            const request = Number(data.request);
            const resolve = this.importWaiters.get(request);
            if (resolve) {
              this.importWaiters.delete(request);
              resolve({ ok: Number(data.code) === 0 && Boolean(data.has), code: Number(data.code) || 0 });
            }
          } else if (data.type === 'ir') {
            const request = Number(data.request);
            const resolve = this.importWaiters.get(request);
            if (resolve) {
              this.importWaiters.delete(request);
              resolve({ ok: Number(data.code) === 0 && Boolean(data.has), code: Number(data.code) || 0 });
            }
          } else if (data.type === 'polyphony') {
            this.polyphony = Number(data.value) || this.polyphony;
            for (const fn of this.polyphonyListeners) {
              fn(this.polyphony, String(data.reason ?? ''));
            }
          } else if (data.type === 'error') {
            this.setStatus('error', String(data.message));
          }
        };

        this.setStatus(ctx.state === 'running' ? 'running' : 'suspended');
      } catch (err) {
        this.loadPromise = null;
        const message = err instanceof Error ? err.message : String(err);
        this.setStatus('error', message);
        throw err;
      }
    })();

    return this.loadPromise;
  }

  /**
   * Resume the context if it is suspended. Safe to call from any gesture (and
   * from `noteOn`); a no-op before the context exists or when already running.
   */
  async resumeIfSuspended(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    if ((ctx.state as string) === 'running') return;
    try {
      await ctx.resume();
      if ((this.ctx?.state as string) === 'running') this.setStatus('running');
    } catch {
      /* a later gesture will retry */
    }
  }

  /** Must be called from a user gesture on iOS/Safari. */
  async resume(): Promise<void> {
    const ctx = this.ctx ?? this.ensureContext();
    if (ctx.state !== 'running') {
      await ctx.resume();
      this.setStatus('running');
    }
  }

  async suspend(): Promise<void> {
    if (this.ctx && this.ctx.state === 'running') {
      await this.ctx.suspend();
      this.setStatus('suspended');
    }
  }

  async close(): Promise<void> {
    this.node?.disconnect();
    this.masterGain?.disconnect();
    this.analyser?.disconnect();
    if (this.ctx) await this.ctx.close();
    this.ctx = null;
    this.node = null;
    this.analyser = null;
    this.masterGain = null;
    this.loadPromise = null;
    this.wasmReady = false;
    this.pendingNotes.clear();
    const waiters = this.deferredImports;
    this.deferredImports = [];
    for (const resolve of waiters) resolve({ ok: false, code: -2 });
    const irWaiters = this.deferredIrs;
    this.deferredIrs = [];
    for (const resolve of irWaiters) resolve({ ok: false, code: -2 });
    const sampleWaiters = this.deferredSamples;
    this.deferredSamples = [];
    for (const resolve of sampleWaiters) resolve({ ok: false, code: -2 });
    this.importWaiters.clear();
    this.setStatus('idle');
  }

  /** Apply a parameter through the matching AudioParam. */
  setParam(id: ParamId, value: number, immediate = false) {
    if (!this.node || !this.ctx) return;
    const name = PARAM_NAMES[id];
    const param = this.node.parameters.get(name);
    if (!param) return;
    const t = this.ctx.currentTime;
    const v = clamp(value, param.minValue, param.maxValue);
    if (immediate || DISCRETE_PARAMS.has(id)) {
      param.setValueAtTime(v, t);
    } else {
      // Browser-side smoothing: no DSP-internal ramp needed (prd.md §5.1).
      param.setTargetAtTime(v, t, 0.008);
    }
  }

  applyState(state: SynthState, immediate = false) {
    for (const [id, value] of Object.entries(state.params)) {
      this.setParam(Number(id) as ParamId, value, immediate);
    }
    // The second instance travels the message path, not the AudioParams.
    if (state.params2) this.setParamsB(state.params2);
    state.routes.forEach((route, index) => this.setRoute(index, route));
    // Patches may carry fewer routes than the engine has slots: clear the rest
    // so a previous patch cannot leave a stray modulation running.
    for (let index = state.routes.length; index < MAX_ROUTES; index++) {
      this.setRoute(index, { src: 'lfo', dst: 'cutoff', amount: 0, enabled: false });
    }
  }

  /**
   * Install one cycle as the imported wavetable. Resolves with the core's
   * verdict; the analysis happens on the render thread's message path, never
   * inside an audio block.
   */
  importWavetable(cycle: Float32Array): Promise<WavetableResult> {
    this.pendingCycle = cycle;
    if (!this.ctx) {
      // No core yet. Keep the cycle for the next start, but do not make the
      // caller wait for a promise nothing is going to answer.
      return Promise.resolve({ ok: false, code: -2 });
    }
    return new Promise((resolve) => {
      if (!this.node || !this.wasmReady) {
        this.deferredImports.push(resolve);
        return;
      }
      this.sendWavetable(cycle, resolve);
    });
  }

  /** Forget the imported cycle; patches asking for it fall back to the banks. */
  clearWavetable() {
    this.pendingCycle = null;
    this.node?.port.postMessage({ type: 'wavetableClear', request: ++this.importSeq });
  }

  private sendWavetable(cycle: Float32Array, resolve: (result: WavetableResult) => void) {
    const request = ++this.importSeq;
    this.importWaiters.set(request, resolve);
    this.node?.port.postMessage({ type: 'wavetable', request, samples: cycle });
  }

  /** Install a sample for the sampler oscillator. */
  importSample(samples: Float32Array, sampleRate: number): Promise<WavetableResult> {
    this.pendingSample = { samples, rate: sampleRate };
    if (!this.ctx) return Promise.resolve({ ok: false, code: -2 });
    return new Promise((resolve) => {
      if (!this.node || !this.wasmReady) {
        this.deferredSamples.push(resolve);
        return;
      }
      this.sendSample(samples, sampleRate, resolve);
    });
  }

  clearSample() {
    this.pendingSample = null;
    this.node?.port.postMessage({ type: 'sampleClear', request: ++this.importSeq });
  }

  private sendSample(samples: Float32Array, rate: number, resolve: (result: WavetableResult) => void) {
    const request = ++this.importSeq;
    this.importWaiters.set(request, resolve);
    this.node?.port.postMessage({ type: 'sample', request, samples, sampleRate: rate });
  }

  private flushSample() {
    const pending = this.pendingSample;
    const waiters = this.deferredSamples;
    this.deferredSamples = [];
    if (!pending || !this.node) {
      for (const resolve of waiters) resolve({ ok: false, code: -2 });
      return;
    }
    this.sendSample(pending.samples, pending.rate, (result) => {
      for (const resolve of waiters) resolve(result);
    });
  }

  /** Install an impulse response for the reverb section. */
  importIR(samples: Float32Array): Promise<WavetableResult> {
    this.pendingIr = samples;
    if (!this.ctx) return Promise.resolve({ ok: false, code: -2 });
    return new Promise((resolve) => {
      if (!this.node || !this.wasmReady) {
        this.deferredIrs.push(resolve);
        return;
      }
      this.sendIr(samples, resolve);
    });
  }

  clearIR() {
    this.pendingIr = null;
    this.node?.port.postMessage({ type: 'irClear', request: ++this.importSeq });
  }

  private sendIr(samples: Float32Array, resolve: (result: WavetableResult) => void) {
    const request = ++this.importSeq;
    this.importWaiters.set(request, resolve);
    this.node?.port.postMessage({ type: 'ir', request, samples });
  }

  private flushIr() {
    const samples = this.pendingIr;
    const waiters = this.deferredIrs;
    this.deferredIrs = [];
    if (!samples || !this.node) {
      for (const resolve of waiters) resolve({ ok: false, code: -2 });
      return;
    }
    this.sendIr(samples, (result) => {
      for (const resolve of waiters) resolve(result);
    });
  }

  private flushWavetable() {
    const cycle = this.pendingCycle;
    const waiters = this.deferredImports;
    this.deferredImports = [];
    if (!cycle || !this.node) {
      for (const resolve of waiters) resolve({ ok: false, code: -2 });
      return;
    }
    this.sendWavetable(cycle, (result) => {
      for (const resolve of waiters) resolve(result);
    });
  }

  /** Set one parameter of instance B (the layer/split timbre). */
  setParamB(id: ParamId, value: number) {
    this.node?.port.postMessage({ type: 'paramB', id, value });
  }

  /** Send the whole of instance B, for loading a patch or restoring at startup. */
  setParamsB(values: Record<number, number>) {
    this.node?.port.postMessage({ type: 'paramsB', values });
  }

  /** How notes are routed between the two instances. */
  setInstanceRoute(route: InstanceRoute) {
    this.instanceRoute = route;
    this.node?.port.postMessage({ type: 'instanceRoute', ...route });
  }

  setRoute(index: number, route: ModRoute) {
    if (index >= MAX_ROUTES) return;
    this.node?.port.postMessage({
      type: 'modRoute',
      index,
      src: route.src,
      dst: route.dst,
      amount: route.amount,
      enabled: route.enabled,
    });
  }

  /**
   * Start a note. `pan` places it in the stereo image (-1 left, 1 right) and is
   * only used by the song player, which pans each layer; a played note stays
   * centred and takes the shortest path (raw MIDI bytes).
   */
  noteOn(note: number, velocity = 1, pan = 0) {
    const level = clamp(velocity, 0, 1);
    if (!this.wasmReady) {
      this.pendingNotes.set(note, { velocity: level, pan });
      return;
    }
    if (Math.abs(pan) < 0.005) {
      const buf = new Uint8Array([0x90, note & 0x7f, Math.round(level * 127)]);
      this.node?.port.postMessage(buf.buffer, [buf.buffer]);
      return;
    }
    this.node?.port.postMessage({
      type: 'noteOnPan',
      note,
      velocity: level,
      pan: clamp(pan, -1, 1),
    });
  }

  noteOff(note: number) {
    this.pendingNotes.delete(note);
    const buf = new Uint8Array([0x80, note & 0x7f, 0]);
    this.node?.port.postMessage(buf.buffer, [buf.buffer]);
  }

  /**
   * Global wheel, NORMALIZED -1..1 — not semitones. The core applies
   * PITCH_BEND_RANGE once at render, so callers pass the raw wheel value.
   * (The old `semitones` name misled callers into pre-scaling, which bent
   * range^2 semitones at full wheel.)
   *
   * `atFrame` names the frame the bend applies at, on the same clock as a note's `atFrame`:
   * the worklet applies it between render chunks at that frame, so a bend that shares a MIDI
   * packet with a note lands with the note instead of a block later. Omitted, the bend applies
   * when its message arrives, as before.
   */
  pitchBend(value: number, atFrame?: number) {
    const message: { type: string; value: number; atFrame?: number } = { type: 'pitchBend', value };
    if (atFrame !== undefined) message.atFrame = atFrame;
    this.node?.port.postMessage(message);
  }

  /**
   * Absolute frame for a wall-clock timestamp (a MIDI event's `receivedTime`, a pointer event's
   * `timeStamp`). `undefined` when the context has not started, or the timestamp is not a
   * finite number — the caller then takes the immediate path.
   */
  frameForTimestamp(timestampMs: number | undefined): number | undefined {
    const ctx = this.ctx;
    if (!ctx) return undefined;
    return frameAtTimestamp(timestampMs, ctx.currentTime, ctx.sampleRate, performance.now());
  }

  /** Channel pressure, 0..1 (feeds the AFTERTOUCH modulation source). */
  aftertouch(value: number) {
    this.node?.port.postMessage({ type: 'aftertouch', value });
  }

  modWheel(value: number) {
    this.node?.port.postMessage({ type: 'modWheel', value });
  }

  allNotesOff() {
    this.node?.port.postMessage({ type: 'allNotesOff' });
  }

  setMuted(muted: boolean) {
    this.node?.port.postMessage({ type: 'mute', value: muted });
  }

  /** Route the output to a chosen device (Chromium-only; a no-op elsewhere). */
  async setOutputDevice(id: string): Promise<boolean> {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!ctx || typeof ctx.setSinkId !== 'function') return false;
    await ctx.setSinkId(id);
    return true;
  }

  /**
   * Bend one note by `semitones` (MPE: bends are per note, not per synth).
   * `atFrame` names the frame the bend applies at, on the same clock as a note's `atFrame`;
   * omitted, the bend applies when its message arrives, as before.
   */
  noteBend(note: number, semitones: number, atFrame?: number) {
    const message: { type: string; note: number; semitones: number; atFrame?: number } = {
      type: 'noteBend',
      note,
      semitones,
    };
    if (atFrame !== undefined) message.atFrame = atFrame;
    this.node?.port.postMessage(message);
  }

  /** Push a 128-entry cent table to the core (microtuning). */
  setTuning(table: Float32Array) {
    if (!this.node) return;
    for (let note = 0; note < 128; note++) {
      this.node.port.postMessage({ type: 'tuning', note, cents: table[note] ?? 0 });
    }
  }

  setPolyphony(value: number) {
    this.node?.port.postMessage({ type: 'setPolyphony', value });
  }

  triggerSmoothDowngrade() {
    this.node?.port.postMessage({ type: 'downgrade' });
  }

  /** Time-domain samples for the oscilloscope / VU meter. */
  getTimeDomain(target: Float32Array): boolean {
    if (!this.analyser) return false;
    if (target.length !== this.timeBuffer.length) this.timeBuffer = new Float32Array(target.length);
    this.analyser.getFloatTimeDomainData(this.timeBuffer as Float32Array<ArrayBuffer>);
    target.set(this.timeBuffer.subarray(0, target.length));
    return true;
  }

  getState(): EngineStatus {
    return this.status;
  }

  /**
   * Whether the engine is genuinely playing: the graph exists *and* the context
   * is running. The UI gates on this, not on the context alone.
   */
  isReady(): boolean {
    return this.node !== null && this.ctx !== null && (this.ctx.state as string) === 'running';
  }

  /** Whether the graph has been built, whatever the context is doing. */
  hasGraph(): boolean {
    return this.node !== null;
  }
}

/**
 * How long startup waits for `AudioContext.resume()` before carrying on. Long
 * enough that a slow phone is not cut off, short enough that a promise nobody
 * is going to answer does not hold the start button hostage.
 */
const RESUME_GRACE_MS = 2500;

export const engine = new AudioEngine();
