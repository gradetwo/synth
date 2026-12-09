import { lazy, Suspense, useRef, useState, useSyncExternalStore } from 'react';
import { store } from '@/state/store';
import { fxGraphOpen } from '@/state/overlays';
import { useLang, useParam, useRoutes } from '@/hooks/useSynth';
import { WaveImportError } from '@/audio/wavefile';
import { clearUserIr, getUserIr, importUserIr, subscribeUserIr } from '@/audio/ir';
import { toast } from '@/components/Toast';
import {
  DELAY_SYNCS,
  FX_KIND_LABELS,
  FX_SLOTS,
  LFO_TARGETS,
  LFO_WAVES,
  MOD_DESTS,
  MOD_DST_LABELS,
  MOD_SRC_LABELS,
  MOD_SOURCES,
  Param,
  SPEC_BY_ID,
  WAVES,
  filterToInt,
  intToDelaySync,
  intToFilter,
  intToModDst,
  intToModSrc,
  chainId,
  fxKindCanBeParallel,
  fxKindToInt,
  intToFxKind,
  modDstToInt,
  modSrcToInt,
  parallelId,
  type FxKind,
  type ParamId,
  type Wave,
  intToWave,
} from '@/audio/params';
import { wavetableName, wavetableValueToRecipe } from '@/audio/wavetable';
import type { ModuleId } from '@/state/layout';
import { Knob, Led, ParamLed, Segment, WaveSelect } from '@/components/controls';
import { FilterCurve, LfoRateLabel, MiniWave } from '@/components/canvas';
import { AdsrEditor } from '@/components/AdsrEditor';
import { ModuleShell } from '@/components/Module';
const UserWavePicker = lazy(() => import('@/components/UserWavePicker').then((m) => ({ default: m.UserWavePicker })));
const UserSamplePicker = lazy(() => import('@/components/UserSamplePicker').then((m) => ({ default: m.UserSamplePicker })));
import { t } from '@/i18n';

function ParamWaveSelect({ id, waves }: { id: number; waves: Wave[] }) {
  const value = Math.round(useParam(id as ParamId));
  return (
    <WaveSelect
      value={value}
      waves={waves}
      onChange={(i) => store.setParam(id as never, i, { immediate: true })}
    />
  );
}

function ParamSegment({
  id,
  options,
  colorful,
  label,
}: {
  id: number;
  options: { label: string; value: number; title?: string }[];
  colorful?: boolean;
  label?: string;
}) {
  const value = Math.round(useParam(id as ParamId));
  return (
    <Segment
      value={value}
      options={options}
      colorful={colorful}
      label={label}
      onChange={(v) => store.setParam(id as never, v, { immediate: true })}
    />
  );
}

// --------------------------------------------------------------------- OSC

const OSC_IDS = [
  [
    Param.OSC1_WAVE,
    [Param.OSC1_PITCH, Param.OSC1_DETUNE, Param.OSC1_LEVEL, Param.OSC1_PW, Param.OSC1_PAN, Param.OSC1_UNISON, Param.OSC1_SPREAD],
    Param.OSC1_SUB,
    Param.OSC1_SUB_LEVEL,
  ],
  [
    Param.OSC2_WAVE,
    [Param.OSC2_PITCH, Param.OSC2_DETUNE, Param.OSC2_LEVEL, Param.OSC2_PW, Param.OSC2_PAN, Param.OSC2_UNISON, Param.OSC2_SPREAD],
    Param.OSC2_SUB,
    Param.OSC2_SUB_LEVEL,
  ],
] as const;

function OscModule({ which }: { which: 1 | 2 }) {
  const color = which === 1 ? '#4da3ff' : '#35d0c5';
  const lang = useLang();
  const [waveId, mainIds, subId, subLevelId] = OSC_IDS[which - 1];
  const wave = intToWave(useParam(waveId));
  const pwId = mainIds[3];
  const pwValue = useParam(pwId);
  const sub = SPEC_BY_ID[subId];
  const sync = SPEC_BY_ID[Param.OSC1_SYNC];
  return (
    <ModuleShell id={which === 1 ? 'osc1' : 'osc2'}>
      <ParamWaveSelect id={waveId} waves={WAVES} />
      <div className="knob-row">
        {mainIds.map((id) => {
          const base = SPEC_BY_ID[id];
          const spec =
            id === pwId && wave === 'wavetable'
              ? { ...base, label: `WT ${wavetableName(wavetableValueToRecipe(pwValue), lang)}` }
              : base;
          return <Knob key={id} spec={spec} />;
        })}
      </div>
      <div className="knob-row sub-row">
        <ParamSegment
          id={sub.id}
          label={sub.label}
          options={[
            { label: 'OFF', value: 0, title: t('module.subOff') },
            { label: '-1', value: 1, title: t('module.subOne') },
            { label: '-2', value: 2, title: t('module.subTwo') },
          ]}
        />
        <Knob spec={SPEC_BY_ID[subLevelId]} />
      </div>
      {which === 1 ? (
        <>
          <div className="knob-row sub-row">
            <Knob spec={SPEC_BY_ID[Param.OSC_FM]} />
            <Knob spec={SPEC_BY_ID[Param.OSC_RING]} />
            <ParamSegment
              id={sync.id}
              label={sync.label}
              options={[
                { label: 'OFF', value: 0, title: t('module.syncOff') },
                { label: 'ON', value: 1, title: t('module.syncOn') },
              ]}
            />
            <Knob spec={SPEC_BY_ID[Param.NOISE_MIX]} />
          </div>
          <div className="mini-label">{t('module.oscShaping')}</div>
        </>
      ) : null}
      {(wave === 'wavetable' || wave === 'sample') && (
        <Suspense fallback={null}>
          {wave === 'wavetable' ? <UserWavePicker which={which} /> : <UserSamplePicker which={which} />}
        </Suspense>
      )}
      <MiniWave which={which} color={color} />
      <div className="mini-label">WAVE PREVIEW</div>
    </ModuleShell>
  );
}

// ------------------------------------------------------------------ FILTER

const FILTER_TYPES = [
  ['LP', 'lp'],
  ['HP', 'hp'],
  ['BP', 'bp'],
  ['NT', 'nt'],
  ['CMB', 'comb'],
  ['FRM', 'formant'],
  ['SEM', 'sem'],
] as const;

function FilterModule() {
  const type = intToFilter(useParam(Param.FILTER_TYPE));
  const routing = useParam(Param.FILTER_ROUTING);
  const type2 = intToFilter(useParam(Param.FILTER2_TYPE));
  const second = routing > 0.5;
  const parallel = routing > 1.5;
  const filterOpts = (list: readonly (readonly [string, Parameters<typeof filterToInt>[0]])[]) =>
    list.map(([label, key]) => ({ label, value: filterToInt(key), title: t(`filter.${key}`) }));
  return (
    <ModuleShell id="filter">
      <ParamSegment
        id={Param.FILTER_TYPE}
        colorful
        label={t('module.filterType')}
        options={filterOpts(FILTER_TYPES)}
      />
      <ParamSegment
        id={Param.FILTER_ROUTING}
        label={t('module.filterRouting')}
        options={[
          { label: 'OFF', value: 0, title: t('filter.routingOff') },
          { label: 'SER', value: 1, title: t('filter.routingSeries') },
          { label: 'PAR', value: 2, title: t('filter.routingParallel') },
        ]}
      />
      <div className="filter-grid">
        <Knob spec={SPEC_BY_ID[Param.FILTER_CUTOFF]} big />
        <div className="filter-side">
          <Knob spec={SPEC_BY_ID[Param.FILTER_RES]} />
          <Knob spec={SPEC_BY_ID[Param.FILTER_DRIVE]} />
          <Knob spec={SPEC_BY_ID[Param.FILTER_ENV_AMT]} />
          {/* Only the continuous multimode reads a morph position; on the other
              six types the knob would do nothing, so it is not shown. */}
          {type === 'sem' ? <Knob spec={SPEC_BY_ID[Param.FILTER_MORPH]} /> : null}
          <div className="filter-toggles">
            <div className="toggle-cell">
              <span className="lbl">KBD</span>
              <ParamLed id={Param.FILTER_KBD} label={t('module.kbdTrack')} />
            </div>
            <div className="toggle-cell">
              <span className="lbl">2×</span>
              <ParamLed id={Param.OVERSAMPLE} label={t('filter.oversample')} />
            </div>
          </div>
        </div>
      </div>
      {second ? (
        <>
          <ParamSegment
            id={Param.FILTER2_TYPE}
            colorful
            label={t('module.filterType')}
            options={filterOpts(FILTER_TYPES.filter(([, k]) => k !== 'comb' && k !== 'formant'))}
          />
          <div className="filter-grid">
            <Knob spec={SPEC_BY_ID[Param.FILTER2_CUTOFF]} big />
            <div className="filter-side">
              <Knob spec={SPEC_BY_ID[Param.FILTER2_RES]} />
              <Knob spec={SPEC_BY_ID[Param.FILTER2_DRIVE]} />
              {parallel ? <Knob spec={SPEC_BY_ID[Param.FILTER_BLEND]} /> : null}
            </div>
          </div>
        </>
      ) : null}
      <FilterCurve />
      <div className="mini-label">
        {type === 'comb'
          ? 'FREQ RESPONSE · COMB RESONATOR'
          : type === 'formant'
            ? 'FREQ RESPONSE · VOWEL A–E–I–O–U'
            : type === 'sem'
              ? 'FREQ RESPONSE · 12dB/OCT · LP→BP→NT→HP'
              : `FREQ RESPONSE · ${type === 'lp' ? '-24dB/OCT' : '-12dB/OCT'}`}
        {second ? ` · 2-STAGE ${parallel ? 'PAR' : 'SER'} · ${type2.toUpperCase()}` : ''}
      </div>
    </ModuleShell>
  );
}

// --------------------------------------------------------------------- ENV

function EnvModule() {
  return (
    <ModuleShell id="env">
      <AdsrEditor title="AMP ENV" />
      <AdsrEditor
        title="FILTER ENV"
        ids={[Param.FILTER_ENV_ATTACK, Param.FILTER_ENV_DECAY, Param.FILTER_ENV_SUSTAIN, Param.FILTER_ENV_RELEASE]}
      />
      <div className="env-foot">
        <ParamSegment
          id={Param.VOICE_MODE}
          label={t('module.voiceMode')}
          options={[
            { label: 'POLY', value: 0, title: t('module.modePoly') },
            { label: 'MONO', value: 1, title: t('module.modeMono') },
            { label: 'LEGATO', value: 2, title: t('module.modeLegato') },
          ]}
        />
        <Knob spec={SPEC_BY_ID[Param.GLIDE]} />
      </div>
    </ModuleShell>
  );
}

// --------------------------------------------------------------------- LFO

const LFO_TARGET_OPTS = LFO_TARGETS.map((name, i) => ({ label: name.toUpperCase(), value: i }));

const LFO_IDS = [
  [Param.LFO_WAVE, Param.LFO_RATE, Param.LFO_DEPTH, Param.LFO_TARGET, Param.LFO_RETRIG, Param.LFO_ONESHOT, 'lfo'],
  [Param.LFO2_WAVE, Param.LFO2_RATE, Param.LFO2_DEPTH, Param.LFO2_TARGET, Param.LFO2_RETRIG, Param.LFO2_ONESHOT, 'lfo2'],
] as const;

function LfoBank({ which }: { which: 1 | 2 }) {
  const [wave, rate, depth, target, retrig, oneshot, pfx] = LFO_IDS[which - 1];
  return (
    <>
      <ParamWaveSelect id={wave} waves={LFO_WAVES} />
      <div className="knob-row">
        <Knob spec={SPEC_BY_ID[rate]} />
        <Knob spec={SPEC_BY_ID[depth]} />
      </div>
      <ParamSegment id={target} label={t(`module.${pfx}Target`)} options={LFO_TARGET_OPTS} />
      {which === 1 ? (
        <div className="lfo-foot">
          <MiniWave which={1} color="#fb923c" lfo />
          <ParamLed id={Param.LFO_SYNC} label={t('module.lfoSync')} />
          <span className="hint">SYNC</span>
          <LfoRateLabel />
        </div>
      ) : null}
      <div className="lfo-modes">
        <ParamLed id={retrig} label={t(`module.${pfx}Retrig`)} />
        <span className="hint">{t('module.lfoRetrigShort')}</span>
        <ParamLed id={oneshot} label={t(`module.${pfx}Oneshot`)} />
        <span className="hint">{t('module.lfoOneshotShort')}</span>
      </div>
    </>
  );
}

function LfoModule() {
  const lfo2On = useParam(Param.LFO2_ON) >= 0.5;
  const [lfo2Peek, setLfo2Peek] = useState(false);
  const lfo2Open = lfo2On || lfo2Peek;
  return (
    <ModuleShell id="lfo">
      <LfoBank which={1} />
      <div className={`lfo2${lfo2On ? ' on' : ' off'}${lfo2Open ? ' open' : ''}`}>
        <div className="module-subhead">
          <span className="bar" />
          <button type="button" className="fx-head" aria-expanded={lfo2Open} onClick={() => setLfo2Peek((v) => !v)}>
            <span className="title">LFO 2</span>
          </button>
          <ParamLed id={Param.LFO2_ON} label={t('module.lfo2On')} />
        </div>
        {lfo2Open ? <LfoBank which={2} /> : null}
      </div>
    </ModuleShell>
  );
}

// ------------------------------------------------------------- MOD MATRIX

function ModMatrix() {
  const routes = useRoutes();
  return (
    <ModuleShell id="matrix">
      <div className="matrix-list">
        {routes.map((route, i) => (
          <div className="mrow" key={i}>
            <select
              className="badge badge-sel"
              style={{ color: 'var(--lfo)' }}
              value={modSrcToInt(route.src)}
              onChange={(e) => store.setRoute(i, { src: intToModSrc(Number(e.target.value)) })}
              aria-label={t('module.matrixSrc')}
            >
              {MOD_SOURCES.map((src, si) => (
                <option key={src} value={si}>
                  {MOD_SRC_LABELS[src]}
                </option>
              ))}
            </select>
            <span className="arrow">─▶</span>
            <select
              className="badge badge-sel"
              value={modDstToInt(route.dst)}
              onChange={(e) => store.setRoute(i, { dst: intToModDst(Number(e.target.value)) })}
              aria-label={t('module.matrixDst')}
            >
              {MOD_DESTS.map((dst, di) => (
                <option key={dst} value={di}>
                  {MOD_DST_LABELS[dst]}
                </option>
              ))}
            </select>
            <input
              type="range"
              className="mod-range bipolar"
              min={-1}
              max={1}
              step={0.01}
              value={route.amount}
              // The fill grows outwards from the centre, so the sign is visible.
              style={
                {
                  ['--p' as string]: `${((route.amount + 1) / 2) * 100}%`,
                  ['--c' as string]: '50%',
                } as React.CSSProperties
              }
              onChange={(e) => store.setRoute(i, { amount: Number(e.target.value) })}
              aria-label={t('module.matrixAmt')}
            />
            <Led
              on={route.enabled}
              onToggle={(v) => store.setRoute(i, { enabled: v })}
              label={t('module.matrixEnable')}
              color="var(--matrix)"
            />
            <button type="button" className="route-del" title={t('module.matrixDelete')} onClick={() => store.removeRoute(i)}>
              ✕
            </button>
          </div>
        ))}
      </div>
      <button type="button" className="add-route" onClick={() => store.addRoute()}>
        {t('module.addRoute')}
      </button>
    </ModuleShell>
  );
}

// ---------------------------------------------------------------------- FX

/**
 * The effect chain (A5): which effect runs at each of the six positions.
 *
 * Reordering is a swap between neighbours, which is what "reorderable" means
 * when every position holds one effect and the chain is a permutation — it can
 * never lose an effect or run one twice. Each chip also carries the send (∥)
 * switch where a send is meaningful.
 */
function FxChain() {
  // One hook per position, written out: a hook called from a loop or a callback
  // would break the rules of hooks the moment the chain length changed.
  const chain = [
    intToFxKind(useParam(chainId(0))),
    intToFxKind(useParam(chainId(1))),
    intToFxKind(useParam(chainId(2))),
    intToFxKind(useParam(chainId(3))),
    intToFxKind(useParam(chainId(4))),
    intToFxKind(useParam(chainId(5))),
  ];

  const swap = (a: number, b: number) => {
    const first = chain[a];
    const second = chain[b];
    store.setParam(chainId(a), fxKindToInt(second), { immediate: true });
    store.setParam(chainId(b), fxKindToInt(first), { immediate: true });
  };

  return (
    <div className="fx-chain" data-unit="chain">
      <div className="fx-chain-head" title={t('fx.chainHint')}>
        {t('fx.chain')}
        <button
          type="button"
          className="fx-graph-open"
          data-act="fx-graph"
          aria-label={t('fxg.title')}
          title={t('fxg.hintOn')}
          onClick={() => fxGraphOpen.set(true)}
        >
          {t('fxg.title')}
        </button>
      </div>
      <div className="fx-chain-list">
        {chain.map((kind, slot) => (
          <ChainChip
            key={slot}
            slot={slot}
            kind={kind}
            onSwap={swap}
          />
        ))}
      </div>
    </div>
  );
}

function ChainChip({
  slot,
  kind,
  onSwap,
}: {
  slot: number;
  kind: FxKind;
  onSwap: (a: number, b: number) => void;
}) {
  const parallel = useParam(parallelId(slot)) >= 0.5;
  return (
    <span className="fx-chip" data-slot={slot} data-kind={kind}>
      <button
        type="button"
        className="fx-move"
        data-act="left"
        aria-label={t('fx.moveLeft')}
        disabled={slot === 0}
        onClick={() => onSwap(slot, slot - 1)}
      >
        ‹
      </button>
      <span className="fx-chip-name">{FX_KIND_LABELS[kind]}</span>
      {fxKindCanBeParallel(kind) && (
        <button
          type="button"
          className={`fx-par${parallel ? ' on' : ''}`}
          data-act="parallel"
          data-setting={`fxParallel${slot + 1}`}
          aria-pressed={parallel}
          aria-label={t('fx.parallel')}
          title={t('fx.parallelHint')}
          onClick={() => store.setParam(parallelId(slot), parallel ? 0 : 1, { immediate: true })}
        >
          ∥
        </button>
      )}
      <button
        type="button"
        className="fx-move"
        data-act="right"
        aria-label={t('fx.moveRight')}
        disabled={slot === FX_SLOTS - 1}
        onClick={() => onSwap(slot, slot + 1)}
      >
        ›
      </button>
    </span>
  );
}

function FxModule() {
  const reverbOn = useParam(Param.FX_REVERB_ON) >= 0.5;
  const delayOn = useParam(Param.FX_DELAY_ON) >= 0.5;
  const sync = intToDelaySync(useParam(Param.FX_DELAY_SYNC));
  const pingPong = useParam(Param.FX_DELAY_PINGPONG) >= 0.5;
  const impulse = useParam(Param.FX_REVERB_MODE) >= 0.5;
  const ir = useSyncExternalStore(subscribeUserIr, getUserIr, getUserIr);
  const irFile = useRef<HTMLInputElement>(null);

  const pickIr = async (file: File) => {
    try {
      const loaded = await importUserIr(file);
      store.setParam(Param.FX_REVERB_MODE, 1, { immediate: true });
      if (store.getParam(Param.FX_REVERB_ON) < 0.5) {
        store.setParam(Param.FX_REVERB_ON, 1, { immediate: true });
      }
      toast(t('ir.loaded', { name: loaded.name }));
    } catch (error) {
      const code = error instanceof WaveImportError ? error.code : 'decode';
      toast(t(`ir.err.${code === 'short' || code === 'silent' || code === 'notFinite' || code === 'noRoom' ? code : 'decode'}`));
    }
  };
  return (
    <ModuleShell id="fx">
      <FxChain />
      <div className="fx-grid">
        <div className={`fx-unit${reverbOn ? ' on' : ' off'}`} data-unit="reverb">
          <div className="fx-title">
            <ParamLed id={Param.FX_REVERB_ON} label={t('module.reverbOn')} />
            REVERB
          </div>
          <div className="seg reverb-mode">
            {[
              { label: t('ir.algo'), value: 0 },
              { label: t('ir.ir'), value: 1 },
            ].map((option) => (
              <button
                key={option.label}
                type="button"
                className={option.value === (impulse ? 1 : 0) ? 'active' : ''}
                data-setting={`reverbMode${option.value}`}
                onClick={() => store.setParam(Param.FX_REVERB_MODE, option.value, { immediate: true })}
              >
                {option.label}
              </button>
            ))}
          </div>
          {impulse ? (
            <div className="wt-row" data-unit="ir">
              <button
                type="button"
                className="roll-btn"
                data-act="import"
                title={t('ir.hint')}
                onClick={() => irFile.current?.click()}
              >
                {t('ir.import')}
              </button>
              <Knob spec={SPEC_BY_ID[Param.FX_CONV_TRIM]} />
              {ir && (
                <button
                  type="button"
                  className="roll-btn"
                  data-act="clear"
                  title={t('ir.clearHint')}
                  onClick={() => {
                    clearUserIr();
                    toast(t('ir.cleared'));
                  }}
                >
                  ✕
                </button>
              )}
              <span className="wt-name" data-act="name">
                {ir ? ir.name : t('ir.none')}
              </span>
              <input
                ref={irFile}
                type="file"
                accept="audio/*,.wav,.wave,.aif,.aiff,.flac,.ogg,.mp3"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void pickIr(file);
                }}
              />
            </div>
          ) : (
            <div className="knob-row">
              {[Param.FX_REVERB_SIZE, Param.FX_REVERB_MIX, Param.FX_REVERB_DAMP, Param.FX_REVERB_WIDTH, Param.FX_REVERB_PREDELAY].map((id) => (
                <Knob key={id} spec={SPEC_BY_ID[id]} />
              ))}
            </div>
          )}
        </div>
        <div className="fx-sep" />
        <div className={`fx-unit${delayOn ? ' on' : ' off'}`} data-unit="delay">
          <div className="fx-title">
            <ParamLed id={Param.FX_DELAY_ON} label={t('module.delayOn')} />
            DELAY
          </div>
          <div className="seg dly-sync">
            {DELAY_SYNCS.map((label, i) => (
              <button
                key={label}
                type="button"
                className={label === sync ? 'active' : ''}
                onClick={() => store.setParam(Param.FX_DELAY_SYNC, i, { immediate: true })}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="knob-row">
            {[Param.FX_DELAY_FB, Param.FX_DELAY_MIX, Param.FX_DELAY_DAMP].map((id) => (
              <Knob key={id} spec={SPEC_BY_ID[id]} />
            ))}
          </div>
          <button
            type="button"
            className={`dly-ping${pingPong ? ' on' : ''}`}
            data-setting="delayPingPong"
            aria-pressed={pingPong}
            title={t('fx.pingPongHint')}
            onClick={() => store.setParam(Param.FX_DELAY_PINGPONG, pingPong ? 0 : 1, { immediate: true })}
          >
            {t('fx.pingPong')}
          </button>
        </div>
      </div>
    </ModuleShell>
  );
}

// --------------------------------------------------------------------- FX 2

const FX2_STRIPS: readonly [string, ParamId, readonly ParamId[], boolean?][] = [
  ['CHORUS', Param.FX_CHORUS_ON, [Param.FX_CHORUS_DEPTH, Param.FX_CHORUS_RATE, Param.FX_CHORUS_MIX]],
  ['FLANGER', Param.FX_FLANGER_ON, [Param.FX_FLANGER_RATE, Param.FX_FLANGER_FB, Param.FX_FLANGER_MIX]],
  ['PHASER', Param.FX_PHASER_ON, [Param.FX_PHASER_RATE, Param.FX_PHASER_FB, Param.FX_PHASER_MIX]],
  ['DRIVE', Param.FX_DRIVE_ON, [Param.FX_DRIVE_AMT, Param.FX_DRIVE_MIX]],
  ['module.crush', Param.FX_CRUSH_ON, [Param.FX_CRUSH_BITS, Param.FX_CRUSH_DOWN, Param.FX_CRUSH_AA, Param.FX_CRUSH_MIX]],
  [
    'module.eq',
    Param.FX_EQ_ON,
    [
      Param.FX_EQ_LOW_GAIN,
      Param.FX_EQ_LOW_FREQ,
      Param.FX_EQ_MID_GAIN,
      Param.FX_EQ_MID_FREQ,
      Param.FX_EQ_MID_Q,
      Param.FX_EQ_HIGH_GAIN,
      Param.FX_EQ_HIGH_FREQ,
      Param.FX_EQ_MIX,
    ],
    true,
  ],
  ['module.transient', Param.FX_TRANSIENT_ON, [Param.FX_TRANSIENT_ATTACK, Param.FX_TRANSIENT_SUSTAIN, Param.FX_TRANSIENT_MIX]],
];

function FxStrip({ title, ledId, ids, wide }: { title: string; ledId: ParamId; ids: readonly ParamId[]; wide?: boolean }) {
  const on = useParam(ledId) >= 0.5;
  const [peek, setPeek] = useState(false);
  const open = on || peek;
  return (
    <div className={`fx2-strip${on ? ' on' : ' off'}${open ? ' open' : ''}${wide ? ' wide' : ''}`}>
      <div className="fx-title">
        <ParamLed id={ledId} label={t('module.ledAria', { title })} />
        <button type="button" className="fx-head" aria-expanded={open} onClick={() => setPeek((v) => !v)}>
          {title}
        </button>
      </div>
      {open ? (
        <div className="knob-row">
          {ids.map((id) => (
            <Knob key={id} spec={SPEC_BY_ID[id]} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Fx2Module() {
  return (
    <ModuleShell id="fx2">
      <div className="fx2-grid">
        {FX2_STRIPS.map(([label, ledId, ids, wide]) => (
          <FxStrip
            key={ledId}
            title={label.startsWith('module.') ? t(label) : label}
            ledId={ledId}
            ids={ids}
            wide={wide}
          />
        ))}
      </div>
    </ModuleShell>
  );
}

/** Render the module identified by a layout id. */
export function ModuleFor({ id }: { id: ModuleId }) {
  switch (id) {
    case 'osc1':
      return <OscModule which={1} />;
    case 'osc2':
      return <OscModule which={2} />;
    case 'filter':
      return <FilterModule />;
    case 'env':
      return <EnvModule />;
    case 'lfo':
      return <LfoModule />;
    case 'matrix':
      return <ModMatrix />;
    case 'fx':
      return <FxModule />;
    case 'fx2':
      return <Fx2Module />;
    default:
      return null;
  }
}
