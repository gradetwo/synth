/**
 * Single source of truth for the UI.
 *
 * A tiny external store (no dependency) consumed through `useSyncExternalStore`.
 * Every mutation pushes the affected parameter to the AudioEngine's AudioParam,
 * so the DSP never has to poll the UI.
 */

import { engine } from '@/audio/engine';
import {
  createDefaultState,
  DEFAULT_PARAMS,
  DEFAULT_ROUTES,
  clamp,
  intToWave,
  type ModDst,
  type ModRoute,
  type ModSrc,
  type ParamId,
  type SynthState,
  WAVES,
} from '@/audio/params';
import {
  defaultLayout,
  moveModule,
  normalizeLayout,
  type LayoutState,
  type ModuleId,
  type Theme,
  type ViewMode,
} from './layout';
// The factory table itself is *not* imported here: `presets.ts` is a 10.2 KB
// gzip chunk of patch data that a first visit never reads (P9.26). It arrives
// through `ensurePresets()` when the drawer opens, the prev/next buttons are
// used, or a stored id has to be resolved. Only the model and the identity of
// the boot patch come from the first screen.
import {
  DEFAULT_PRESET,
  presetParams,
  presetRoutes,
  type Preset,
  type PresetCategory,
} from './preset-model';
import { midiLibrary, trackTitle, type Track } from '@/midi/library';
import { midiPlayer } from '@/midi/player';
import { parseMidi, writeMidi, type MidiSong } from '@/midi/smf';
import { midi } from '@/audio/midi';
import { midiOut } from '@/midi/output';
import { setMidiOutEnabled } from '@/audio/noteBus';
import { temperamentById, temperamentTable } from '@/audio/tuning';
import { scalaTable, type ScalaScale } from '@/audio/scala';
import { bindCc, unbindParam } from '@/audio/ccmap';
import {
  applyScene as applySceneToLayout,
  makeScene,
  normalizeScenes,
  SCENES_KEY,
  type Scene,
} from './scenes';
import {
  decodePatch,
  decodePatchAsync,
  downloadText,
  encodePatch,
  encodePatchAsync,
  shareUrl,
  type PatchPayload,
  type SharedSong,
} from './share';
import { setLang } from '@/i18n';
import { parsePatchFile } from './patchfile';
import {
  captureFxTemplateParams,
  findFxTemplate,
  fxTemplateEntries,
  type FxTemplate,
} from './fxtemplates';
import { clipTemplateFromClip, type ClipTemplate } from '@/midi/cliptemplates';
import type { MidiClip } from '@/midi/clips';
import { SCHEMA_VERSION, mergeKnown, unwrap, wrap } from './persist';

const STORAGE_KEY = 'gs1:state:v1';
const USER_KEY = 'gs1:user-presets:v1';
const LAYOUT_KEY = 'gs1:layout:v1';

interface Snapshot {
  state: SynthState;
  layout: LayoutState;
  currentPresetId: string;
  /**
   * The current sound's display name and tag.
   *
   * They ride in the snapshot because the first screen has to name the patch
   * before the factory library is fetched (P9.26): on a fresh install this is the
   * boot constant, otherwise it is what the stored document carried.
   */
  currentPresetName: string;
  currentPresetTag: string;
  userPresets: Preset[];
  canUndo: boolean;
  canRedo: boolean;
  /** Parameter waiting for a MIDI CC while CC Learn is armed. */
  midiLearn: number | null;
  /** Saved workspace scenes. */
  scenes: Scene[];
  activeSlot: 'a' | 'b';
  slotFilled: { a: boolean; b: boolean };
  version: number;
}

/**
 * Thrown by `allPresets()` before the factory library has been fetched.
 *
 * Deliberately an error and not an empty list: a caller that forgot to
 * `await store.ensurePresets()` would otherwise paint an empty drawer (or a
 * wrong count) and read like a data bug. A named throw makes the missing load
 * the obvious thing at the call site.
 */
export class PresetsNotLoadedError extends Error {
  constructor() {
    super('factory presets are not loaded yet — await store.ensurePresets() first');
    this.name = 'PresetsNotLoadedError';
  }
}

function cloneState(state: SynthState): SynthState {
  return {
    params: { ...state.params },
    params2: { ...state.params2 },
    routes: state.routes.map((r) => ({ ...r })),
    power: state.power,
  };
}

function cloneLayout(layout: LayoutState): LayoutState {
  return {
    ...layout,
    order: [...layout.order],
    collapsed: { ...layout.collapsed },
    autoCollapsed: [...layout.autoCollapsed],
    flowPos: Object.fromEntries(Object.entries(layout.flowPos).map(([k, v]) => [k, [...v] as [number, number]])),
    fxGraphPos: Object.fromEntries(
      Object.entries(layout.fxGraphPos).map(([k, v]) => [k, [...v] as [number, number]]),
    ),
    // Templates are part of the document history: a saved or deleted one has to
    // survive an undo like any other workspace change.
    fxTemplates: layout.fxTemplates.map((template) => ({ ...template, params: { ...template.params } })),
    clipTemplates: layout.clipTemplates.map((template) => ({
      ...template,
      notes: template.notes.map((note) => ({ ...note })),
    })),
    flowHidden: [...layout.flowHidden],
  };
}

/**
 * One undoable step. It covers everything that makes up the *document*: the
 * patch, the workspace layout, the user's presets and their recorded/imported
 * tracks — not preferences such as language or theme, which are handled by the
 * layout mutators but are intentionally not part of undo.
 */
interface HistoryEntry {
  state: SynthState;
  layout: LayoutState;
  userPresets: Preset[];
  currentPresetId: string;
  /**
   * The display name/tag, when the document carries them. Optional because a
   * `.gs1proj` written before they were stored has only the id (see
   * `adoptPresetIdentity`).
   */
  currentPresetName?: string;
  currentPresetTag?: string;
  clips: Track[];
  currentClipId: string;
}

function loadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/**
 * Validate stored presets. A preset is user data, so a broken one is dropped
 * rather than loaded into the drawer, and a preset that predates a field simply
 * uses the current default for it.
 */
function normalizeUserPresets(raw: unknown): Preset[] {
  if (!Array.isArray(raw)) return [];
  const out: Preset[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const preset = entry as Partial<Preset>;
    if (typeof preset.id !== 'string' || !preset.params || typeof preset.params !== 'object') continue;
    if (out.some((existing) => existing.id === preset.id)) continue;
    out.push({ ...(entry as Preset) });
  }
  return out;
}

/**
 * Write a document, reporting whether storage took it.
 *
 * The return value is what lets a project switch tell "the workspace is live but
 * the disk is full" apart from "it is saved" (P10.4); everything else ignores it
 * and keeps the old behaviour of carrying on without storage.
 */
function saveJson(key: string, value: unknown): boolean {
  // Raw writes replace a document wholesale; drop any cached bytes for the
  // key first so a later dirty check cannot mistake old storage for these.
  jsonCache.delete(key);
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    /* storage may be unavailable (private mode); the synth still works */
    return false;
  }
}

/**
 * `saveJson` with a dirty check in front of it.
 *
 * A knob drag commits once per pointermove, and most of those writes re-encode
 * byte-identical JSON: the layout document does not change at all while a
 * parameter moves, and even the patch document repeats itself whenever a value
 * settles back onto what is already stored. The cache holds the exact string
 * that last went into storage under each key, so a hit proves the bytes are
 * already there and the write can be skipped whole; a miss pays one stringify
 * and one setItem, exactly as before. A rejected write clears the cache so the
 * next commit retries rather than believing stale bytes are live, and callers
 * that replace storage behind the cache's back (the constructor's quarantine
 * of a newer-schema document) keep their direct `saveJson`.
 */
const jsonCache = new Map<string, string>();

/**
 * Forget the cached bytes for `key` (all keys when omitted).
 *
 * The cache only proves "these exact strings are in storage". Anything that
 * writes, deletes, or replaces a document behind the cache's back — the raw
 * `saveJson` calls, the project manager swapping live documents, a test
 * clearing localStorage — must invalidate it first, or a later dirty check
 * would skip a write the storage no longer holds.
 */
export function invalidatePersisted(key?: string): void {
  if (key === undefined) jsonCache.clear();
  else jsonCache.delete(key);
}

function saveJsonIfChanged(key: string, value: unknown): boolean {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return false;
  }
  if (jsonCache.get(key) === text) return true;
  try {
    localStorage.setItem(key, text);
    jsonCache.set(key, text);
    return true;
  } catch {
    jsonCache.delete(key);
    return false;
  }
}

/** Longest share URL a chat client is likely to keep intact. */
const MAX_SHARE_URL = 16_000;

export class SynthStore {
  private state: SynthState;
  private layout: LayoutState;
  private userPresets: Preset[];
  /**
   * The factory table, or null until `ensurePresets()` has fetched it.
   *
   * Null is a distinct state from "empty": `allPresets()` throws on it so a
   * caller cannot mistake "the chunk has not arrived" for "there are none".
   */
  private factoryPresets: Preset[] | null = null;
  /** One in-flight fetch, shared by every caller of `ensurePresets()`. */
  private presetsLoad: Promise<Preset[]> | null = null;
  private currentPresetId: string = DEFAULT_PRESET.id;
  private currentPresetName: string = DEFAULT_PRESET.name;
  private currentPresetTag: string = DEFAULT_PRESET.tag;
  private transientPreset: Preset | null = null;
  private history: HistoryEntry[] = [];
  /** Parameter waiting for a CC, or null (transient: not part of the document). */
  private midiLearn: number | null = null;
  private scenes: Scene[] = [];
  private historyIndex = -1;
  private historyTimer: number | undefined;
  private slots: { a: SynthState | null; b: SynthState | null } = { a: null, b: null };
  private slotFilled = { a: false, b: false };
  private activeSlot: 'a' | 'b' = 'a';
  private templateSeq = 0;
  private listeners = new Set<() => void>();
  private paramListeners = new Map<number, Set<() => void>>();
  private persistTimer: number | undefined;
  private lastLivePersistAt = 0;
  private lastState: SynthState | null = null;
  private lastLayout: LayoutState | null = null;
  private lastPresetKey = '';
  private version = 0;
  private snapshot: Snapshot;

  constructor() {
    // A fresh store reads whatever is in storage and makes it its baseline.
    // Tests (and any other code) may have written or cleared documents behind
    // the dirty-check cache's back since the last instance, so start clean:
    // the first commit after construction always pays the real write.
    invalidatePersisted();
    const rawState = loadJson<unknown>(STORAGE_KEY);
    const stored = unwrap(rawState);
    if (!stored && rawState) {
      // Written by a newer build. Keep the original aside rather than
      // overwriting it with defaults, so a later version can still recover it.
      try {
        localStorage.setItem(`${STORAGE_KEY}.newer`, JSON.stringify(rawState));
      } catch {
        /* storage may be unavailable; nothing else to do */
      }
    }
    const persisted = stored ? mergeKnown<SynthState & { presetId?: string; presetName?: string; presetTag?: string }>(
      { ...createDefaultState(), presetId: '', presetName: '', presetTag: '' },
      stored.data,
    ) : null;
    this.state =
      persisted && persisted.params ? persisted : { ...createDefaultState(), presetId: '' };
    this.layout = normalizeLayout(unwrap(loadJson<unknown>(LAYOUT_KEY))?.data ?? null);
    setLang(this.layout.lang);
    this.userPresets = normalizeUserPresets(unwrap(loadJson<unknown>(USER_KEY))?.data);
    // The patch is restored from storage, so the name shown for it has to be
    // restored too: opening the app used to display the first factory preset
    // while the engine held last session's patch, and playing straight away
    // sounded like neither.
    //
    // The saved *name* is what makes that possible without the factory library
    // (P9.26). A document written before the name was stored only carries the id,
    // so a factory id falls back to the boot constant until `ensurePresets()`
    // reads the table and corrects it — which is also the rule a id that names
    // nothing has always followed.
    const savedPreset = this.userPresets.find((preset) => preset.id === persisted?.presetId);
    if (savedPreset) {
      this.currentPresetId = savedPreset.id;
      this.currentPresetName = savedPreset.name;
      this.currentPresetTag = savedPreset.tag;
    } else if (persisted?.presetId) {
      this.currentPresetId = persisted.presetId;
      this.currentPresetName = persisted.presetName || DEFAULT_PRESET.name;
      this.currentPresetTag = persisted.presetTag || DEFAULT_PRESET.tag;
    }
    this.scenes = normalizeScenes(unwrap(loadJson<unknown>(SCENES_KEY))?.data ?? null);
    this.snapshot = this.buildSnapshot();
    // Entry zero is the state the session started from, so the very first
    // action is undoable.
    this.recordHistory();
    // A deferred live-drag write must land before this page stops being the
    // one the user is looking at: a fresh tab opened within the defer window
    // would otherwise boot from the stale document and then overwrite the
    // newer value with it. Hiding, blurring or unloading flushes first.
    if (typeof window !== 'undefined') {
      const flush = () => this.flushPersist();
      window.addEventListener('pagehide', flush);
      window.addEventListener('blur', flush);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
      });
    }
  }

  private buildSnapshot(): Snapshot {
    this.slotFilled.a = this.slots.a !== null;
    this.slotFilled.b = this.slots.b !== null;
    return {
      state: this.state,
      layout: this.layout,
      currentPresetId: this.currentPresetId,
      currentPresetName: this.currentPresetName,
      currentPresetTag: this.currentPresetTag,
      userPresets: this.userPresets,
      midiLearn: this.midiLearn,
      scenes: this.scenes,
      canUndo: this.historyIndex > 0,
      canRedo: this.historyIndex >= 0 && this.historyIndex < this.history.length - 1,
      activeSlot: this.activeSlot,
      slotFilled: this.slotFilled,
      version: this.version,
    };
  }

  /**
   * Rebuild and announce the snapshot, without writing storage.
   *
   * Used when a change is *derived* rather than authored — reconciling the
   * displayed preset identity once the factory table can contradict it. The next
   * real commit persists whatever it settled on.
   */
  private notify(changedParams?: Iterable<number>) {
    for (const fn of this.listeners) fn();
    if (changedParams) {
      for (const id of changedParams) {
        const set = this.paramListeners.get(id);
        if (set) for (const fn of set) fn();
      }
    } else {
      for (const set of this.paramListeners.values()) {
        for (const fn of set) fn();
      }
    }
  }

  private publish() {
    this.version += 1;
    this.snapshot = this.buildSnapshot();
    this.notify();
  }

  private persistNow(): boolean {
    if (this.persistTimer !== undefined) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    const presetKey = `${this.currentPresetId} ${this.currentPresetName} ${this.currentPresetTag}`;
    let ok = true;
    if (this.state !== this.lastState || presetKey !== this.lastPresetKey) {
      ok = saveJsonIfChanged(
        STORAGE_KEY,
        wrap({
          ...this.state,
          presetId: this.currentPresetId,
          presetName: this.currentPresetName,
          presetTag: this.currentPresetTag,
        }),
      );
      if (ok) {
        this.lastState = this.state;
        this.lastPresetKey = presetKey;
      }
    }
    if (this.layout !== this.lastLayout) {
      const lok = saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
      if (lok) this.lastLayout = this.layout;
      ok = ok && lok;
    }
    return ok;
  }

  /** Flush any deferred live-drag persistence immediately (pointerup / pagehide). */
  flushPersist() {
    if (this.persistTimer !== undefined) this.persistNow();
  }

  private schedulePersist() {
    if (typeof window === 'undefined') {
      this.persistNow();
      return;
    }
    // Leading edge too: the first live change after a quiet spell writes at
    // once, so a single slider step is durable immediately; a drag's later
    // moves coalesce into one trailing write per window.
    const wait = 180 - (Date.now() - this.lastLivePersistAt);
    if (wait <= 0) {
      this.lastLivePersistAt = Date.now();
      this.persistNow();
      return;
    }
    if (this.persistTimer !== undefined) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = undefined;
      this.lastLivePersistAt = Date.now();
      this.persistNow();
    }, wait);
  }

  private commit(changedParams?: Iterable<number>, live = false): boolean {
    this.version += 1;
    this.snapshot = this.buildSnapshot();
    this.notify(changedParams);
    if (live) {
      this.schedulePersist();
      return true;
    }
    return this.persistNow();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  subscribeParam = (id: ParamId, fn: () => void): (() => void) => {
    let set = this.paramListeners.get(id);
    if (!set) {
      set = new Set();
      this.paramListeners.set(id, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.paramListeners.delete(id);
    };
  };

  getSnapshot = (): Snapshot => this.snapshot;

  // ------------------------------------------------------------- parameters

  /** The instance the panels are editing. */
  get activeInstance(): 1 | 2 {
    return this.layout.activeInstance;
  }

  /**
   * Parameters are read and written for the *active* instance, which is what
   * makes the whole panel instance-aware without a single component knowing
   * about instances: a knob reads this and gets whichever layer the player is
   * editing.
   */
  getParam(id: ParamId): number {
    const set = this.activeInstance === 2 ? this.state.params2 : this.state.params;
    return set[id] ?? DEFAULT_PARAMS[id] ?? 0;
  }

  /**
   * The whole parameter set of the instance the panels are editing.
   *
   * `getParam` answers one id at a time; a view that renders a *picture* of the
   * patch — the effect graph, which reads chain slots, wire gains and node
   * routing together — needs the set. Reading `state.params` directly is what
   * made that picture always instance 1 while its edits went to the active one
   * (§一.8): the fix is to ask the store, which knows which layer is live.
   * The reference is stable between writes, so a selector can bail out on it.
   */
  getActiveParams(): Record<number, number> {
    return this.activeInstance === 2 ? this.state.params2 : this.state.params;
  }

  setParam(id: ParamId, value: number, opts: { immediate?: boolean; live?: boolean } = {}) {
    const key = this.activeInstance === 2 ? 'params2' : 'params';
    const set = this.state[key];
    if (set[id] === value) return;
    this.state = { ...this.state, [key]: { ...set, [id]: value } };
    if (this.activeInstance === 2) engine.setParamB(id, value);
    else engine.setParam(id, value, opts.immediate);
    this.scheduleHistory();
    this.commit([id], opts.live);
  }

  /**
   * Apply a batch of parameters as one change.
   *
   * Rebuilding the routing graph writes 37 of them at once. Committing each
   * separately meant 37 rounds of notifications and 74 storage writes for one
   * user action — slow everywhere and seconds of frozen interface on a slow
   * WebKit, so a rebuild that touches many parameters lands as a single change.
   */
  setParams(entries: [ParamId, number][], opts: { immediate?: boolean; live?: boolean } = {}) {
    const key = this.activeInstance === 2 ? 'params2' : 'params';
    let next = this.state[key];
    const changedIds: number[] = [];
    for (const [id, value] of entries) {
      if (next[id] === value) continue;
      if (changedIds.length === 0) next = { ...next };
      next[id] = value;
      changedIds.push(id);
      if (this.activeInstance === 2) engine.setParamB(id, value);
      else engine.setParam(id, value, opts.immediate);
    }
    if (changedIds.length === 0) return;
    this.state = { ...this.state, [key]: next };
    this.scheduleHistory();
    this.commit(changedIds, opts.live);
  }

  /** Switch which instance the panels edit. */
  setActiveInstance(instance: 1 | 2) {
    if (this.layout.activeInstance === instance) return;
    this.layout = { ...this.layout, activeInstance: instance };
    this.commit();
  }

  /** Layer / split routing for the two instances. */
  setInstanceRouting(patch: { mode?: 'single' | 'layer' | 'split'; splitNote?: number }) {
    const next = {
      instanceMode: patch.mode ?? this.layout.instanceMode,
      splitNote: patch.splitNote ?? this.layout.splitNote,
    };
    if (next.instanceMode === this.layout.instanceMode && next.splitNote === this.layout.splitNote) return;
    this.layout = { ...this.layout, ...next };
    this.syncInstanceRouting();
    this.commit();
  }

  /** Push the routing to the engine (start-up and after every change). */
  syncInstanceRouting() {
    engine.setInstanceRoute({
      mode: this.layout.instanceMode === 'layer' ? 1 : this.layout.instanceMode === 'split' ? 2 : 0,
      splitNote: this.layout.splitNote,
      aLo: 0,
      aHi: 1,
      bLo: 0,
      bHi: 1,
    });
  }

  setRoute(index: number, patch: Partial<ModRoute>) {
    const routes = this.state.routes.map((r, i) => (i === index ? { ...r, ...patch } : r));
    this.state = { ...this.state, routes };
    const route = routes[index];
    if (route) engine.setRoute(index, route);
    this.scheduleHistory();
    this.commit();
  }

  addRoute() {
    if (this.state.routes.length >= 8) return;
    const routes = [...this.state.routes, { src: 'lfo' as ModSrc, dst: 'cutoff' as ModDst, amount: 0.5, enabled: false }];
    this.state = { ...this.state, routes };
    engine.setRoute(routes.length - 1, routes[routes.length - 1]);
    this.commit();
  }

  removeRoute(index: number) {
    if (this.state.routes.length <= 1) return;
    const routes = this.state.routes.filter((_, i) => i !== index);
    this.state = { ...this.state, routes };
    routes.forEach((r, i) => engine.setRoute(i, r));
    this.commit();
  }

  // ----------------------------------------------------------------- presets

  /** Whether the factory library has been fetched (P9.26). */
  get presetsLoaded(): boolean {
    return this.factoryPresets !== null;
  }

  /**
   * Fetch the factory preset library (`state/presets.ts`).
   *
   * A first visit never needs it: the boot patch is a constant, `applyPreset`
   * works on any `Preset` it is handed, and a stored id only has to be
   * *validated* once something is going to show the list. So the 10.2 KB gzip
   * table arrives the first time one of these happens:
   *
   *   * the preset drawer is opened (its list is built from `allPresets()`);
   *   * the top bar's prev/next buttons step through it;
   *   * a project or snapshot is loaded whose selected patch is not one of the
   *     presets that travelled with it and the drawing has to say which;
   *   * `applyPresetById()` is asked for an id.
   *
   * A `.gs1.json` patch file is *not* on that list: it carries a complete patch
   * and is applied as one, so importing a file never fetches the table.
   *
   * Idempotent, so a second caller joins the first fetch. A rejected fetch
   * clears the memo so the next open retries instead of the drawer staying
   * blank for the rest of the session.
   */
  async ensurePresets(): Promise<void> {
    if (this.factoryPresets) return;
    if (!this.presetsLoad) {
      this.presetsLoad = import('./presets').then((module) => module.FACTORY_PRESETS);
    }
    let list: Preset[];
    try {
      list = await this.presetsLoad;
    } catch (error) {
      this.presetsLoad = null;
      throw error;
    }
    if (this.factoryPresets) return;
    this.factoryPresets = list;
    this.reconcilePresetIdentity();
    // Persist the corrected identity: a stored id that turned out to name
    // nothing now reads back as the patch the bar is actually showing.
    this.commit();
  }

  /**
   * Point the displayed identity at the preset the id really names.
   *
   * Before the library arrives the id is taken on trust (see the constructor).
   * Afterwards an id that names nothing falls back the way `deletePreset` always
   * has: the first factory patch.
   */
  private reconcilePresetIdentity() {
    const resolved =
      this.transientPreset?.id === this.currentPresetId
        ? this.transientPreset
        : this.userPresets.find((preset) => preset.id === this.currentPresetId) ??
          this.factoryPresets?.find((preset) => preset.id === this.currentPresetId);
    if (resolved) {
      this.currentPresetName = resolved.name;
      this.currentPresetTag = resolved.tag;
      return;
    }
    const first = this.factoryPresets?.[0];
    this.currentPresetId = first?.id ?? DEFAULT_PRESET.id;
    this.currentPresetName = first?.name ?? DEFAULT_PRESET.name;
    this.currentPresetTag = first?.tag ?? DEFAULT_PRESET.tag;
  }

  /**
   * The name and tag to show for the current sound.
   *
   * Always available, whether or not the factory library has been fetched: the
   * snapshot's copy starts from the boot constant (or the stored document) and
   * `ensurePresets()` corrects it. `currentPreset()` cannot promise that, which
   * is why the top bar reads this instead.
   */
  currentPresetLabel(): { name: string; tag: string } {
    return { name: this.currentPresetName, tag: this.currentPresetTag };
  }

  /**
   * Every preset, the user's first.
   *
   * Throws `PresetsNotLoadedError` while the factory table is missing rather than
   * returning just the user's own: a drawer built from the short list would look
   * like a data bug, and the fix (`await store.ensurePresets()`) should be
   * obvious at the call site.
   */
  allPresets(): Preset[] {
    if (!this.factoryPresets) throw new PresetsNotLoadedError();
    return [...this.userPresets, ...this.factoryPresets];
  }

  currentPreset(): Preset | undefined {
    return (
      this.userPresets.find((p) => p.id === this.currentPresetId) ??
      this.factoryPresets?.find((p) => p.id === this.currentPresetId) ??
      (this.transientPreset?.id === this.currentPresetId ? this.transientPreset : undefined)
    );
  }

  applyPreset(preset: Preset, opts: { immediate?: boolean } = {}) {
    if (preset.id !== this.transientPreset?.id) this.transientPreset = null;
    const params = presetParams(preset);
    const routes = presetRoutes(preset);
    // A patch with a layer brings it (and its routing); one without leaves the
    // player's own second timbre alone.
    // The merge fills every gap the saved layer left, so the cast is safe.
    const params2: Record<number, number> = preset.params2
      ? { ...DEFAULT_PARAMS, ...(preset.params2 as Record<number, number>) }
      : this.state.params2;
    this.state = { params, params2, routes, power: this.state.power };
    if (preset.params2 && preset.instanceMode) {
      this.layout = {
        ...this.layout,
        instanceMode: preset.instanceMode,
        splitNote: preset.splitNote ?? this.layout.splitNote,
      };
    }
    this.currentPresetId = preset.id;
    this.currentPresetName = preset.name;
    this.currentPresetTag = preset.tag;
    engine.applyState(this.state, opts.immediate ?? true);
    this.recordHistory();
    this.commit();
  }

  /**
   * Apply a preset by id, fetching the factory library if the id may name one.
   *
   * Asynchronous because of that fetch: resolving an id is one of the paths
   * allowed to pull the table in. Returns whether the id named anything.
   */
  async applyPresetById(id: string): Promise<boolean> {
    await this.ensurePresets();
    const preset = this.allPresets().find((p) => p.id === id);
    if (!preset) return false;
    this.applyPreset(preset);
    return true;
  }

  // ----------------------------------------------------------- share / files

  /**
   * The arrangement as it would travel in a share code, or null when there is
   * nothing worth sharing: a built-in demo is not the user's own work.
   */
  private sharedSong(): SharedSong | null {
    const track = midiLibrary.getCurrent();
    if (!track || track.group === 'builtin') return null;
    const song = midiPlayer.getSong();
    if (!song || song.notes.length === 0) return null;
    const tracks = song.tracks && song.tracks.length > 1 ? song.tracks : undefined;
    const midi = writeMidi(song.notes, { bpm: song.bpm, name: track.title[0], tracks });
    return {
      name: trackTitle(track),
      midi,
      mix: midiPlayer.getLayers().map((layer) => [layer.muted, layer.volume, layer.pan, layer.offset]),
      // Takes travel with the song (P5.4): the MIDI above is the selected take,
      // and the alternates ride alongside so the receiver can switch too.
      ...(song.takes?.length ? { takes: song.takes, takeId: song.takeId } : {}),
    };
  }

  /** Compact, URL-safe code for the current patch (and the song, if there is one). */
  shareCode(): string {
    const song = this.sharedSong();
    return encodePatch(this.state, song ? { song } : undefined);
  }

  /**
   * The same code, deflated when it carries an arrangement: a five-minute song
   * is megabytes of base64 otherwise, and no chat client keeps a link that long.
   * Falls back to the plain code wherever `CompressionStream` is missing.
   */
  async shareCodeAsync(): Promise<string> {
    const song = this.sharedSong();
    return encodePatchAsync(this.state, song ? { song } : undefined);
  }

  /** Full shareable URL. */
  shareLink(): string {
    return shareUrl(this.shareCode());
  }

  /**
   * A share link when the code fits in a URL, otherwise a `.gs1song` file: a
   * long arrangement is megabytes of base64 and every chat client would cut the
   * link. Returns which one happened so the caller can say so.
   */
  async shareOrDownload(): Promise<'link' | 'file'> {
    const code = await this.shareCodeAsync();
    const url = shareUrl(code);
    if (url.length <= MAX_SHARE_URL) {
      history.replaceState(null, '', url);
      return 'link';
    }
    const name = (this.sharedSong()?.name ?? 'gs1-song').replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
    downloadText(
      `${name || 'gs1-song'}.gs1song`,
      JSON.stringify({ format: 'gs1-song', schema: SCHEMA_VERSION, code }, null, 2),
    );
    return 'file';
  }

  /**
   * Apply a `#p=...` share code of either form (plain or deflated). The async
   * path is what the app boots with; the sync one serves `.gs1song` files, which
   * are never compressed.
   */
  async importPatchCodeAsync(code: string): Promise<boolean> {
    const payload = await decodePatchAsync(code);
    return payload ? this.applySharedPayload(payload) : false;
  }

  /** Apply a `#p=...` share code. Returns false if it is malformed. */
  importPatchCode(code: string): boolean {
    const payload = decodePatch(code);
    return payload ? this.applySharedPayload(payload) : false;
  }

  private applySharedPayload(payload: PatchPayload): boolean {
    const preset: Preset = {
      id: `shared-${Date.now()}`,
      name: 'Shared Patch · 分享音色',
      tag: 'SHARED',
      cat: 'USER',
      wave: intToWave(payload.params[2] ?? 0),
      params: payload.params,
      routes: payload.routes.length ? payload.routes : DEFAULT_ROUTES.map((r) => ({ ...r })),
    };
    this.transientPreset = preset;
    this.applyPreset(preset);
    // A song in the code arrives as a MIDI file: the library already knows how
    // to hold one, so the arrangement shows up next to the imported tracks.
    if (payload.song) this.importSharedSong(payload.song);
    return true;
  }

  /** Put a song from a share code (or a `.gs1song` file) into the library. */
  importSharedSong(shared: SharedSong): boolean {
    let song: MidiSong;
    try {
      song = parseMidi(shared.midi, shared.name);
    } catch {
      return false;
    }
    if (!song.notes.length) return false;
    // The code may also carry the takes the sender recorded (P5.4). They are
    // attached as they came (the share reader already validated them) without
    // re-expanding: the MIDI in the code *is* the selected take, so the parsed
    // notes are that take's already, and the editing session expands whichever
    // take is selected next.
    if (shared.takes?.length) {
      song = { ...song, takes: shared.takes, takeId: shared.takeId ?? shared.takes[0].id };
    }
    midiLibrary.put({
      id: `share:${shared.midi.length}:${shared.name}`,
      title: [shared.name, shared.name],
      composer: 'shared',
      group: 'imported',
      song,
    });
    shared.mix.forEach(([muted, volume, pan, offset], index) => {
      midiPlayer.setLayer(index, { muted, volume, pan, offset });
    });
    midiLibrary.saveMix();
    return true;
  }

  /** Download the current patch as a `.gs1.json` file. */
  exportCurrentPreset() {
    // The label is the fallback: unlike `currentPreset()`, it is right even when
    // the factory library has not been fetched (P9.26). The drawer that offers
    // this button has already fetched it, so the two agree in practice.
    const name = this.currentPreset()?.name ?? this.currentPresetName;
    const slug = (name || 'GS1 Patch').split(' · ')[0].replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
    const layered = this.usesLayer();
    const payload = {
      format: 'gs1-preset',
      version: 1,
      name,
      params: this.state.params,
      routes: this.state.routes,
      // Same rule as a saved preset: the layer travels only when it is used.
      ...(layered
        ? {
            params2: this.state.params2,
            instanceMode: this.layout.instanceMode,
            splitNote: this.layout.splitNote,
          }
        : {}),
    };
    downloadText(`${slug || 'gs1-patch'}.gs1.json`, JSON.stringify(payload, null, 2));
  }

  /** Load a `.gs1.json` patch file, or a `.gs1song` arrangement file. */
  importPresetFile(text: string): boolean {
    const file = parsePatchFile(text);
    if (!file) return false;
    if (file.kind === 'song') return this.importPatchCode(file.code);
    this.transientPreset = file.preset;
    this.applyPreset(file.preset);
    return true;
  }

  /**
   * Step to the next/previous preset.
   *
   * Asynchronous for the same reason as `applyPresetById`: the first step on a
   * session that has never shown the list has to fetch it first.
   */
  async stepPreset(dir: 1 | -1): Promise<void> {
    await this.ensurePresets();
    const list = this.allPresets();
    const index = list.findIndex((p) => p.id === this.currentPresetId);
    const next = list[(index + dir + list.length) % list.length];
    if (next) this.applyPreset(next);
  }

  /** Random patch generator (mirrors the reference UI's "随机" button). */
  randomize() {
    const r = (a: number, b: number) => a + Math.random() * (b - a);
    const pick = <T,>(arr: T[]): T => arr[(Math.random() * arr.length) | 0];
    const wave = () => WAVES.indexOf(pick(WAVES));
    const params: Record<number, number> = {
      ...DEFAULT_PARAMS,
      1: 1, 2: wave(), 3: pick([0, 0, 0, -12, 12]), 4: r(-20, 20), 5: r(0.4, 0.8),
      7: Math.random() > 0.25 ? 1 : 0, 8: wave(), 9: pick([0, 0, 0, -12, 7]), 10: r(-30, 30), 11: r(0.2, 0.6),
      13: pick([0, 0, 0, 1, 2]), 14: 10 ** r(2.1, 4.2), 15: r(0, 0.9), 16: r(0, 0.6), 17: r(0, 0.8),
      18: Math.random() > 0.5 ? 1 : 0,
      19: 10 ** r(-3, -0.5), 20: 10 ** r(-2, 0.2), 21: r(0, 0.9), 22: 10 ** r(-2, 0.5),
      23: Math.random() > 0.4 ? 1 : 0, 24: pick([0, 1, 2, 3]), 25: r(0.2, 12), 26: r(0.1, 0.8),
      27: pick([0, 0, 1, 2]),
      29: Math.random() > 0.4 ? 1 : 0, 30: r(0.2, 0.9), 31: r(0.1, 0.5),
      32: Math.random() > 0.5 ? 1 : 0, 33: pick([0, 1, 2, 3]), 34: r(0.2, 0.6), 35: r(0.1, 0.35),
    };
    const preset: Preset = {
      id: `rnd-${Date.now()}`,
      name: 'Random Gen · 随机生成',
      tag: 'RANDOM',
      cat: 'USER',
      wave: intToWave(params[2]),
      params,
      user: false,
    };
    this.applyPreset(preset);
  }

  /** Persist the current patch as a user preset. */
  /** Whether the current patch actually uses the second layer. */
  private usesLayer(): boolean {
    if (this.layout.instanceMode !== 'single') return true;
    return Object.keys(DEFAULT_PARAMS).some(
      (key) => (this.state.params2[Number(key)] ?? DEFAULT_PARAMS[Number(key)]) !== this.state.params[Number(key)],
    );
  }

  savePreset(name?: string) {
    const n = this.userPresets.length + 1;
    const layered = this.usesLayer();
    const preset: Preset = {
      id: `user-${Date.now()}`,
      name: name?.trim() || `MY PRESET ${n} · 我的音色`,
      tag: 'USER',
      cat: 'USER',
      wave: intToWave(this.getParam(2)),
      params: { ...this.state.params },
      routes: this.state.routes.map((r) => ({ ...r })),
      // A layer is part of the sound, so a saved or shared patch carries it —
      // and the routing that decides which keys reach which layer.
      ...(layered
        ? {
            params2: { ...this.state.params2 },
            instanceMode: this.layout.instanceMode,
            splitNote: this.layout.splitNote,
          }
        : {}),
      user: true,
    };
    this.userPresets = [preset, ...this.userPresets];
    saveJson(USER_KEY, wrap(this.userPresets));
    this.currentPresetId = preset.id;
    this.currentPresetName = preset.name;
    this.currentPresetTag = preset.tag;
    this.mark();
    this.commit();
    return preset;
  }

  deletePreset(id: string) {
    this.userPresets = this.userPresets.filter((p) => p.id !== id);
    saveJson(USER_KEY, wrap(this.userPresets));
    if (this.currentPresetId === id) {
      // Back to the first factory patch, the rule this has always followed. The
      // library is loaded whenever this is reachable (the drawer deletes), and
      // the boot constant stands in if it somehow is not.
      const first = this.factoryPresets?.[0];
      this.currentPresetId = first?.id ?? DEFAULT_PRESET.id;
      this.currentPresetName = first?.name ?? DEFAULT_PRESET.name;
      this.currentPresetTag = first?.tag ?? DEFAULT_PRESET.tag;
    }
    this.mark();
    this.commit();
  }

  // ---------------------------------------------------------- undo / redo

  private captureEntry(): HistoryEntry {
    const library = midiLibrary.snapshot();
    return {
      state: cloneState(this.state),
      layout: cloneLayout(this.layout),
      userPresets: this.userPresets.map((p) => ({ ...p })),
      currentPresetId: this.currentPresetId,
      currentPresetName: this.currentPresetName,
      currentPresetTag: this.currentPresetTag,
      clips: library.clips,
      currentClipId: library.currentId,
    };
  }

  /** Record the current document as an undo step. */
  mark() {
    this.recordHistory();
  }

  private recordHistory() {
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(this.captureEntry());
    if (this.history.length > 60) this.history.shift();
    this.historyIndex = this.history.length - 1;
  }

  /** Coalesce a burst of knob movements into one history entry. */
  private scheduleHistory() {
    if (typeof window === 'undefined') {
      this.recordHistory();
      return;
    }
    window.clearTimeout(this.historyTimer);
    this.historyTimer = window.setTimeout(() => this.recordHistory(), 700);
  }

  /** Patch-only restore, used by the A/B slots. */
  private restore(state: SynthState) {
    this.state = cloneState(state);
    engine.applyState(this.state, true);
    this.commit();
  }

  /** Full document restore, used by undo/redo. Returns false when storage refused it. */
  private restoreEntry(entry: HistoryEntry): boolean {
    this.state = cloneState(entry.state);
    this.layout = cloneLayout(entry.layout);
    setLang(this.layout.lang);
    this.userPresets = entry.userPresets.map((p) => ({ ...p }));
    this.adoptPresetIdentity(entry.currentPresetId, entry.currentPresetName, entry.currentPresetTag);
    // A whole-document swap (undo step, project switch, snapshot recall) is a
    // new baseline for every live key: forget the cached bytes first so the
    // dirty check in `commit` cannot mistake the *previous* document's stored
    // strings for these. The writes below are unconditional either way.
    invalidatePersisted();
    const presets = saveJson(USER_KEY, wrap(this.userPresets));
    const layout = saveJson(LAYOUT_KEY, this.layout);
    midiLibrary.restore(entry.clips, entry.currentClipId);
    engine.applyState(this.state, true);
    return this.commit() && presets && layout;
  }

  /**
   * Name the patch a restored document selected.
   *
   * A user preset that travelled with the document resolves straight away. A
   * factory id cannot be checked without the library, so the name the document
   * carried is used in the meantime; `loadDocument` fetches the table when there
   * is no such name, and `reconcilePresetIdentity()` corrects an id that turns
   * out to name nothing. This is the same shape as the constructor's rule for a
   * stored `presetId`: trust it first, correct once the table is readable.
   */
  private adoptPresetIdentity(id: string, name?: string, tag?: string) {
    const user = this.userPresets.find((preset) => preset.id === id);
    if (user) {
      this.currentPresetId = user.id;
      this.currentPresetName = user.name;
      this.currentPresetTag = user.tag;
      return;
    }
    if (!id) {
      this.currentPresetId = DEFAULT_PRESET.id;
      this.currentPresetName = DEFAULT_PRESET.name;
      this.currentPresetTag = DEFAULT_PRESET.tag;
      return;
    }
    this.currentPresetId = id;
    this.currentPresetName = name || DEFAULT_PRESET.name;
    this.currentPresetTag = tag || DEFAULT_PRESET.tag;
  }

  /**
   * Replace the whole document — a restored project or snapshot (P10.4).
   *
   * `layout` must be complete: a project owns only part of it, and the caller
   * merges the player's own preferences in first. The replacement is one undo
   * step, which is what makes "recall this snapshot" a safe thing to click.
   * Returns false when storage refused the write; the document is live either
   * way, and the caller decides what to tell the player.
   */
  loadDocument(entry: HistoryEntry): boolean {
    const stored = this.restoreEntry(entry);
    // One of the paths allowed to pull the factory table in (P9.26): a project
    // or snapshot whose selected patch is not one of the presets that travelled
    // with it can only be *named* by the library, and an id that no longer
    // exists has to fall back the way a stored one does at boot. The fetch is
    // fired after the document is live, so the switch never waits on a chunk.
    const namesNothing =
      !this.userPresets.some((preset) => preset.id === this.currentPresetId) &&
      !entry.currentPresetName;
    if (!this.factoryPresets && this.currentPresetId && namesNothing) {
      void this.ensurePresets().catch(() => {
        /* the constant stays up; opening the drawer retries the fetch */
      });
    } else if (this.factoryPresets) {
      this.reconcilePresetIdentity();
      // `restoreEntry` already committed; this republishes the corrected
      // identity. The next real commit persists it.
      this.publish();
    }
    this.recordHistory();
    return stored;
  }

  undo(): boolean {
    window.clearTimeout(this.historyTimer);
    if (this.historyIndex <= 0) return false;
    this.historyIndex -= 1;
    this.restoreEntry(this.history[this.historyIndex]);
    return true;
  }

  redo(): boolean {
    window.clearTimeout(this.historyTimer);
    if (this.historyIndex >= this.history.length - 1) return false;
    this.historyIndex += 1;
    this.restoreEntry(this.history[this.historyIndex]);
    return true;
  }

  // --------------------------------------------------------------- A/B slots

  /** Save the current patch into the active slot and switch to `slot`. */
  selectSlot(slot: 'a' | 'b') {
    if (slot === this.activeSlot) return;
    this.slots[this.activeSlot] = cloneState(this.state);
    const target = this.slots[slot];
    this.activeSlot = slot;
    if (target) {
      this.restore(target);
    } else {
      this.slots[slot] = cloneState(this.state);
      this.recordHistory();
      this.commit();
    }
  }

  /** Copy the current patch into the other slot without switching. */
  copySlot() {
    const other = this.activeSlot === 'a' ? 'b' : 'a';
    this.slots[other] = cloneState(this.state);
    this.commit();
  }

  // ------------------------------------------------------------------ layout

  toggleCollapsed(id: ModuleId) {
    const collapsed = { ...this.layout.collapsed };
    if (collapsed[id]) delete collapsed[id];
    else collapsed[id] = true;
    this.layout = {
      ...this.layout,
      collapsed,
      // A manual toggle is the user's choice, so it stops being automatic.
      autoCollapsed: this.layout.autoCollapsed.filter((m) => m !== id),
    };
    this.mark();
    this.commit();
  }

  setKeyboardVisible(visible: boolean) {
    if (this.layout.keyboardVisible === visible) return;
    this.layout = { ...this.layout, keyboardVisible: visible };
    this.commit();
  }

  toggleKeyboard() {
    this.setKeyboardVisible(!this.layout.keyboardVisible);
  }

  /**
   * Switch the UI language.
   *
   * Kept synchronous: it is a store API with synchronous callers (the shell test
   * renders right after it). The flicker-free precondition is enforced by the
   * settings drawer, the only UI that calls it — it awaits `loadAllStrings()`
   * first, so by the time the layout commits every lazy panel already has both
   * languages and no frame can show a key name. If that load fails the switch
   * still happens: a missing panel string degrades to its key, which beats a
   * dead switch.
   */
  toggleLang() {
    const next = this.layout.lang === 'zh' ? 'en' : 'zh';
    this.layout = { ...this.layout, lang: next };
    setLang(next);
    this.commit();
  }

  setTheme(theme: Theme) {
    if (this.layout.theme === theme) return;
    this.layout = { ...this.layout, theme };
    this.commit();
  }

  /** Cycle dark → light → auto, used by the quick toggle. */
  cycleTheme() {
    const order: Theme[] = ['dark', 'light', 'auto'];
    const next = order[(order.indexOf(this.layout.theme) + 1) % order.length];
    this.setTheme(next);
  }

  toggleContrast() {
    this.layout = { ...this.layout, contrast: !this.layout.contrast };
    this.commit();
  }

  toggleVelocityMode() {
    this.layout = {
      ...this.layout,
      velocityMode: this.layout.velocityMode === 'touch' ? 'fixed' : 'touch',
    };
    this.commit();
  }

  setHaptics(on: boolean) {
    if (this.layout.haptics === on) return;
    this.layout = { ...this.layout, haptics: on };
    this.commit();
  }

  toggleHaptics() {
    this.setHaptics(!this.layout.haptics);
  }

  moveModuleTo(id: ModuleId, index: number) {
    const order = moveModule(this.layout.order, id, index);
    if (order === this.layout.order) return;
    this.layout = { ...this.layout, order };
    this.commit();
  }

  /** Place `id` immediately before `target` in the order. */
  moveModuleBefore(id: ModuleId, target: ModuleId) {
    if (id === target) return;
    const rest = this.layout.order.filter((m) => m !== id);
    const index = rest.indexOf(target);
    if (index === -1) return;
    this.moveModuleTo(id, index);
  }

  /** Place `id` immediately after `target` in the order. */
  moveModuleAfter(id: ModuleId, target: ModuleId) {
    if (id === target) return;
    const rest = this.layout.order.filter((m) => m !== id);
    const index = rest.indexOf(target);
    if (index === -1) return;
    this.moveModuleTo(id, index + 1);
  }

  resetLayout() {
    this.layout = defaultLayout();
    setLang(this.layout.lang);
    this.commit();
  }

  // ------------------------------------------------------------ signal flow

  setView(view: ViewMode) {
    if (this.layout.view === view) return;
    this.layout = { ...this.layout, view };
    this.mark();
    this.commit();
  }

  setFlowPosition(id: string, pos: [number, number]) {
    // Dragging a node fires continuously: coalesce like a knob sweep.
    this.scheduleHistory();
    this.layout = { ...this.layout, flowPos: { ...this.layout.flowPos, [id]: pos } };
    this.commit();
  }

  /** Move one card of the effect routing graph (coalesced like a node drag). */
  setFxGraphPosition(id: string, pos: [number, number]) {
    this.scheduleHistory();
    this.layout = { ...this.layout, fxGraphPos: { ...this.layout.fxGraphPos, [id]: pos } };
    this.commit();
  }

  resetFxGraphLayout() {
    this.layout = { ...this.layout, fxGraphPos: {} };
    this.mark();
    this.commit();
  }

  // ------------------------------------------------------- effect templates

  /** A saved template id that cannot collide with one already in the list. */
  private nextTemplateId(): string {
    let id = '';
    do {
      id = `fxt-${Date.now().toString(36)}-${this.templateSeq++}`;
    } while (this.layout.fxTemplates.some((template) => template.id === id));
    return id;
  }

  /**
   * Save the routing that is playing now as a workspace template (P7.3).
   *
   * Only the whitelisted graph parameters are captured (`fxtemplates.ts`), so a
   * template can never carry the timbre along with the wiring.
   */
  saveFxTemplate(name: string): FxTemplate {
    const template: FxTemplate = {
      id: this.nextTemplateId(),
      name: name.trim().slice(0, 60) || 'FX',
      params: captureFxTemplateParams((id) => this.getParam(id)),
    };
    this.layout = { ...this.layout, fxTemplates: [...this.layout.fxTemplates, template] };
    this.mark();
    this.commit();
    return template;
  }

  /**
   * Apply a built-in or saved template to the active patch.
   *
   * One `setParams` call, so the 49 parameters land as a single change: one
   * notification, one history step, two storage writes — the same shape as a
   * chain→graph rebuild. Every id outside the whitelist keeps its exact value.
   */
  applyFxTemplate(id: string): boolean {
    const template = findFxTemplate(this.layout.fxTemplates, id);
    if (!template) return false;
    this.setParams(fxTemplateEntries(template), { immediate: true });
    return true;
  }

  /** Remove a saved template. Built-ins are not in the list, so they survive. */
  deleteFxTemplate(id: string): boolean {
    const next = this.layout.fxTemplates.filter((template) => template.id !== id);
    if (next.length === this.layout.fxTemplates.length) return false;
    this.layout = { ...this.layout, fxTemplates: next };
    this.mark();
    this.commit();
    return true;
  }

  // ---------------------------------------------------------- clip templates

  /** A saved clip-template id that cannot collide with one already in the list. */
  private nextClipTemplateId(): string {
    let id = '';
    do {
      id = `clt-${Date.now().toString(36)}-${this.templateSeq++}`;
    } while (this.layout.clipTemplates.some((template) => template.id === id));
    return id;
  }

  /**
   * Save a clip's figure as a workspace template (P10.2).
   *
   * The placement (`start`/`length`/`repeat`/`layer`) is deliberately *not*
   * stored: the figure is the reusable part, and where it sits belongs to the
   * song it came from. Applying one builds a fresh clip through
   * `midi/cliptemplates`, so the template and every clip made from it own their
   * notes outright.
   */
  saveClipTemplate(clip: MidiClip, name?: string): ClipTemplate {
    const template = clipTemplateFromClip(clip, this.nextClipTemplateId(), name);
    this.layout = { ...this.layout, clipTemplates: [...this.layout.clipTemplates, template] };
    this.mark();
    this.commit();
    return template;
  }

  /** Remove a saved clip template. */
  deleteClipTemplate(id: string): boolean {
    const next = this.layout.clipTemplates.filter((template) => template.id !== id);
    if (next.length === this.layout.clipTemplates.length) return false;
    this.layout = { ...this.layout, clipTemplates: next };
    this.mark();
    this.commit();
    return true;
  }

  toggleFlowHidden(id: string) {
    const hidden = this.layout.flowHidden.includes(id)
      ? this.layout.flowHidden.filter((x) => x !== id)
      : [...this.layout.flowHidden, id];
    this.layout = { ...this.layout, flowHidden: hidden };
    this.mark();
    this.commit();
  }

  resetFlow() {
    this.layout = { ...this.layout, flowPos: {}, flowHidden: [] };
    this.mark();
    this.commit();
  }

  setDisplayExpanded(expanded: boolean | null) {
    this.layout = { ...this.layout, displayExpanded: expanded };
    this.mark();
    this.commit();
  }

  /**
   * First-run defaults for phones: keep the essential modules open, collapse the
   * rest and shrink the scope/spectrum row to a single strip.
   */
  applyPhoneDefaults() {
    if (this.layout.phoneDefaults) return;
    const collapsed = { ...this.layout.collapsed };
    const auto: ModuleId[] = ['lfo', 'matrix', 'fx', 'fx2'];
    for (const id of auto) collapsed[id] = true;
    this.layout = {
      ...this.layout,
      collapsed,
      displayExpanded: this.layout.displayExpanded ?? false,
      phoneDefaults: true,
      autoCollapsed: auto,
    };
    this.commit();
  }

  /**
   * Undo the phone first-run collapse when the same browser is used on a
   * desktop-sized screen. Modules the user collapsed by hand are left alone.
   */
  expandAutoCollapsed() {
    if (this.layout.autoCollapsed.length === 0) return;
    const collapsed = { ...this.layout.collapsed };
    for (const id of this.layout.autoCollapsed) delete collapsed[id];
    this.layout = { ...this.layout, collapsed, autoCollapsed: [] };
    this.commit();
  }

  // --------------------------------------------------------------- power etc.

  setPower(on: boolean) {
    if (this.state.power === on) return;
    this.state = { ...this.state, power: on };
    engine.setMuted(!on);
    if (!on) engine.allNotesOff();
    this.commit();
  }

  /** Arm CC Learn for a parameter (null clears it). Not persisted. */
  armMidiLearn(param: number | null) {
    this.midiLearn = param;
    this.commit();
  }

  /** Bind the controller that just arrived to the armed parameter. */
  bindMidiCc(param: number, cc: number) {
    this.layout = { ...this.layout, ccMap: bindCc(this.layout.ccMap, param, cc) };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    this.midiLearn = null;
    this.mark();
    this.commit();
    return this.layout.ccMap;
  }

  clearMidiCc(param: number) {
    this.layout = { ...this.layout, ccMap: unbindParam(this.layout.ccMap, param) };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    this.mark();
    this.commit();
  }

  /** Change the microtuning temperament and push it to the engine. */
  setTemperament(id: string) {
    this.layout = { ...this.layout, temperament: id };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    engine.setTuning(this.tuningTableFor(id));
    this.mark();
    this.commit();
  }

  /** Save the current workspace as a named scene. */
  saveScene(name: string) {
    const scene = makeScene(`scene-${Date.now()}`, name, this.layout);
    this.scenes = [...this.scenes, scene];
    saveJsonIfChanged(SCENES_KEY, wrap(this.scenes));
    this.mark();
    this.commit();
    return scene;
  }

  /** Recall a scene's workspace, leaving preferences alone. */
  applyScene(id: string) {
    const scene = this.scenes.find((entry) => entry.id === id);
    if (!scene) return;
    this.layout = applySceneToLayout(this.layout, scene);
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    this.mark();
    this.commit();
  }

  deleteScene(id: string) {
    this.scenes = this.scenes.filter((entry) => entry.id !== id);
    saveJsonIfChanged(SCENES_KEY, wrap(this.scenes));
    this.mark();
    this.commit();
  }

  /** Send played notes to an external MIDI device. */
  setMidiOut(enabled: boolean, port?: string) {
    this.layout = {
      ...this.layout,
      midiOut: enabled,
      midiOutPort: port ?? this.layout.midiOutPort,
    };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    setMidiOutEnabled(enabled);
    if (enabled) midiOut.selectPort(this.layout.midiOutPort);
    this.mark();
    this.commit();
  }

  /** Quantise grid for recordings. */
  setRecordQuantise(id: string) {
    this.layout = { ...this.layout, recordQuantise: id };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    this.mark();
    this.commit();
  }

  /** Live-input velocity curve. */
  setVelocityCurve(id: string) {
    this.layout = { ...this.layout, velocityCurve: id };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    this.mark();
    this.commit();
  }

  /** MPE input mode. */
  setMpe(enabled: boolean) {
    this.layout = { ...this.layout, mpe: enabled };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    midi.setMpe(enabled);
    this.mark();
    this.commit();
  }

  /** Install an imported Scala scale and switch to it. */
  importTuning(scale: ScalaScale) {
    this.layout = { ...this.layout, temperament: 'custom', customTuning: scale };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    engine.setTuning(scalaTable(scale));
    this.mark();
    this.commit();
  }

  /** The cent table a temperament id currently stands for. */
  tuningTableFor(id: string): Float32Array {
    const custom = this.layout.customTuning;
    if (id === 'custom' && custom) return scalaTable(custom);
    return temperamentTable(temperamentById(id).cents);
  }

  setPolyphony(n: number) {
    this.layout = { ...this.layout, polyphony: n };
    saveJsonIfChanged(LAYOUT_KEY, wrap(this.layout));
    engine.setPolyphony(n);
  }

  /** Clamp helper used by controls. */
  static clamp = clamp;
}

export const store = new SynthStore();
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => store.flushPersist());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) store.flushPersist();
  });
}
export type { Snapshot, PresetCategory };
