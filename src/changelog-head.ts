/**
 * The newest release, on its own.
 *
 * The update banner sits on the first screen and only needs its headline, but
 * importing `CHANGELOG` dragged every release note into the initial bundle —
 * which is exactly the budget the size gate is there to protect. The panel
 * that shows the history loads lazily; this is the one entry the banner reads,
 * and `changelog.test.ts` keeps it identical to `CHANGELOG[0]`.
 *
 * A release ends by rotating this file: the entry that was here moves into
 * `CHANGELOG` (as a literal, right behind the head reference) and the oldest
 * shipped entry moves to the front of `changelog-archive.ts`, so the shipped
 * list stays at `SHIPPED_CHANGELOG_LIMIT`. `changelog.test.ts` fails if any of
 * that is skipped, done twice, or done with a typo.
 */
export interface Release {
  version: string;
  /** ISO date the build shipped. */
  date: string;
  kind: 'sound' | 'feature' | 'fix';
  items: [string, string][];
}

/**
 * Where the source and the full release history live.
 *
 * It sits in this file rather than a new module because the update banner already
 * imports this one — putting it anywhere that pulls in `CHANGELOG` would drag the
 * whole history back into the first-screen chunk, which is what this file exists
 * to avoid.
 */
export const REPO_URL = 'https://github.com/gradetwo/synth';

export const CHANGELOG_HEAD: Release = {
  version: '2.1.10',
  date: '2026-12-08',
  kind: 'fix',
  items: [
    [
      '**更快，也修好了启动时按住的键没声音。** DSP 核心与界面做了多轮性能优化（波表、滤波、混响、LFO 与播放头/选区渲染），同样的工程占用更少 CPU。引擎启动期间按住的键现在会在核心就绪后发声，不再需要松开重按；手机钢琴卷帘拖音符右边缘改长度更容易抓准。',
      '**Faster, and a key held through startup now sounds.** The DSP core and the interface went through several performance passes (wavetables, filters, reverb, LFO, playhead/selection rendering), so the same project costs less CPU. A key pressed while the engine is still starting now sounds once the core is ready instead of needing a re-press, and dragging a note\'s right edge in the phone piano roll is easier to grab.',
    ],
  ],
};
