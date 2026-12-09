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
  version: '2.10.11',
  date: '2026-12-09',
  kind: 'fix',
  items: [
    [
      '**界面在平板与手机上更顺手了。** 横屏平板顶栏溢出统一收进菜单，竖屏平板与横屏手机的视图行顺序、浅色主题更新按钮、混响 IR 行、滤波与 LFO 间距、播放器与钢琴卷帘等一轮布局问题逐项修好；效果图拖拽与实时滑杆改本地状态，键盘弯音/调制轮改引用驱动，拖动更跟手。',
      '**The interface behaves better on tablets and phones.** Landscape-tablet topbar overflow now folds into one menu, and a round of layout fixes covers portrait-tablet and landscape-phone view rows, the light-theme update button, reverb IR rows, filter and LFO spacing, the player and the piano roll. Effect-graph dragging and live sliders use local state, and the keyboard pitch/mod wheels are ref-driven, so dragging tracks the pointer more closely.',
    ],
  ],
};
