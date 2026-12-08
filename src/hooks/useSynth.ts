import type { CcBinding } from '@/audio/ccmap';
import { useCallback, useSyncExternalStore } from 'react';
import { store, type Snapshot } from '@/state/store';
import type { ParamId } from '@/audio/params';
import type { LayoutState, ModuleId, Theme } from '@/state/layout';
import type { ModRoute } from '@/audio/params';
import type { Preset } from '@/state/presets';

/**
 * Selector hooks.
 *
 * `useSyncExternalStore` re-renders a component whenever `subscribe` fires, but
 * bails out when the selected value is `Object.is`-equal to the previous one.
 * Selecting a scalar (or a reference that only changes when that slice changes)
 * therefore keeps a knob drag from re-rendering the whole synth.
 */
const subscribe = store.subscribe;

/** Full snapshot — use sparingly; prefer the selector hooks below. */
export function useSynth(): Snapshot {
  return useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
}

/** One DSP parameter (subscribes only to changes for `id`). */
export function useParam(id: ParamId): number {
  const sub = useCallback((fn: () => void) => store.subscribeParam(id, fn), [id]);
  const get = useCallback(() => store.getParam(id), [id]);
  return useSyncExternalStore(sub, get, get);
}

/**
 * The whole parameter set of the active instance (changes only when that layer
 * does, or when the active instance switches).
 *
 * The effect graph renders many parameters as one picture — which is why it
 * cannot use `useParam` per id — and it must picture the instance its edits go
 * to, not always instance 1 (§一.8).
 */
export function useActiveParams(): Record<number, number> {
  return useSyncExternalStore(
    subscribe,
    () => store.getActiveParams(),
    () => store.getActiveParams(),
  );
}

/** Persisted MIDI CC bindings (re-renders when they change). */
export function useCcMap(): CcBinding[] {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.ccMap,
  );
}

/** MPE input mode (persisted preference). */
export function useMpe(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.mpe,
  );
}

/** Send-to-external-MIDI preference. */
export function useMidiOut(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.midiOut,
  );
}

/** The whole layout object (changes only on layout mutations). */
export function useLayout(): LayoutState {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout,
    () => store.getSnapshot().layout,
  );
}

/** Whether one module is collapsed. */
export function useCollapsed(id: ModuleId): boolean {
  return useSyncExternalStore(
    subscribe,
    () => Boolean(store.getSnapshot().layout.collapsed[id]),
    () => Boolean(store.getSnapshot().layout.collapsed[id]),
  );
}

export function useLang(): 'zh' | 'en' {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.lang,
    () => store.getSnapshot().layout.lang,
  );
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.theme,
    () => store.getSnapshot().layout.theme,
  );
}

export function useContrast(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.contrast,
    () => store.getSnapshot().layout.contrast,
  );
}

export function useKeyboardVisible(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.keyboardVisible,
    () => store.getSnapshot().layout.keyboardVisible,
  );
}

export function useVelocityMode(): 'fixed' | 'touch' {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.velocityMode,
    () => store.getSnapshot().layout.velocityMode,
  );
}

export function useHaptics(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.haptics,
    () => store.getSnapshot().layout.haptics,
  );
}

export function useView(): 'modules' | 'flow' {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.view,
    () => store.getSnapshot().layout.view,
  );
}

export function useFlowPos(): Record<string, [number, number]> {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.flowPos,
    () => store.getSnapshot().layout.flowPos,
  );
}

export function useFlowHidden(): string[] {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.flowHidden,
    () => store.getSnapshot().layout.flowHidden,
  );
}

export function useDisplayExpanded(): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().layout.displayExpanded,
    () => store.getSnapshot().layout.displayExpanded,
  );
}

export function usePower(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().state.power,
    () => store.getSnapshot().state.power,
  );
}

export function usePresetId(): string {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().currentPresetId,
    () => store.getSnapshot().currentPresetId,
  );
}

export function useUserPresets(): Preset[] {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().userPresets,
    () => store.getSnapshot().userPresets,
  );
}

export function useCanUndo(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().canUndo,
    () => store.getSnapshot().canUndo,
  );
}

export function useCanRedo(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().canRedo,
    () => store.getSnapshot().canRedo,
  );
}

export function useActiveSlot(): 'a' | 'b' {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().activeSlot,
    () => store.getSnapshot().activeSlot,
  );
}

export function useSlotFilled(slot: 'a' | 'b'): boolean {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().slotFilled[slot],
    () => store.getSnapshot().slotFilled[slot],
  );
}

/** Modulation routes (stable reference unless routes change). */
export function useRoutes(): ModRoute[] {
  return useSyncExternalStore(
    subscribe,
    () => store.getSnapshot().state.routes,
    () => store.getSnapshot().state.routes,
  );
}
