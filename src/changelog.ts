/**
 * Release history shown by the in-app changelog.
 *
 * Newest first. Every entry carries both languages, so the panel follows the
 * current interface language like the rest of the app. Keep the entry for the
 * version in `package.json` at the top — a unit test enforces that.
 *
 * **Only the newest `SHIPPED_CHANGELOG_LIMIT` releases live here** (P141). The
 * panel and this module are a lazily loaded chunk, but that chunk is still part
 * of `dist`, and every release added another ~1.2 KB of permanently shipped
 * payload — enough to overrun the size budget on its own by v2.1.0. The rest of
 * the history is in `src/changelog-archive.ts`, which nothing that runs may
 * import, and the panel points readers at the repository for it.
 *
 * House style: say what changed for the person using the synth, in one or two
 * sentences. No root causes, no measurement tables, no internal names — those
 * belong in the commit message and `docs/`. "Fixed the crackle on simple
 * patches" is the entry; *why* it crackled is not.
 */

export type ReleaseKind = 'sound' | 'feature' | 'fix';

export interface Release {
  version: string;
  /** ISO date the build shipped. */
  date: string;
  kind: ReleaseKind;
  items: [string, string][];
}

/**
 * How many releases the app carries. Raising it grows the bundle, and the size
 * gate in `scripts/verify-budget.mjs` names what pays for that; the number is
 * exported so `changelog.test.ts` can fail the moment this list grows past it
 * (a new release is added by dropping the oldest one into the archive, not by
 * appending here).
 */
export const SHIPPED_CHANGELOG_LIMIT = 30;

import { CHANGELOG_HEAD } from './changelog-head';

export const CHANGELOG: Release[] = [
  CHANGELOG_HEAD,
  {
    version: '2.1.9',
    date: '2026-10-12',
    kind: 'feature',
    items: [
      [
        '**支持 WebCodecs 硬件加速压缩导出、波表位掩码采样优化与状态持久化脏检查。** 导出功能新增基于 WebCodecs 的 Opus/AAC 原生编码与 16 ms 协作时间分片，彻底杜绝主线程冻结；Ogg 页面批量封装提升 3.1× 封包速度并减少 18.6% 容器冗余。DSP 核心新增波表位掩码直读快速路径与 Worklet 静态参数脏检查。持久化层引入 `saveJsonIfChanged` 脏检查减少 62.5% 的旋钮拖拽写入，32 位单声道 WAV 支持直接内存批量拷贝解码。默认音质与全部 91 条预设指纹完全保持不变。',
        '**WebCodecs hardware-accelerated compressed export, bit-mask wavetable fast path, and store persistence dirty checking.** Song export adds native WebCodecs Opus/AAC encoding with a 16 ms cooperative yield to prevent main-thread UI freezes; batched Ogg pages speed up packing by 3.1x with 18.6% smaller container overhead. The DSP core adds a bit-mask wavetable sampling fast path and Worklet parameter dirty-checking. Persistence adds `saveJsonIfChanged` to skip 62.5% of redundant knob-drag writes, and float32 mono WAVs decode via direct memcpy. Default audio and all 91 preset fingerprints are unchanged.',
      ],
    ],
  },
  {
    version: '2.1.8',
    date: '2026-09-27',
    kind: 'feature',
    items: [
      [
        '**给外部 agent 补上两件工具、放宽渲染的输入与上限，并修好「强制降级其实没释放」。** `gs1.render` 现在三选一：音符列表、内置曲的 `songId`、或 base64 的 MIDI 文件——后两条把一段编曲从几十 KB JSON 变成几 KB；单次渲染上限 30 → **120 秒**、音符 512 → **4096**（旧上限其实会拒绝几乎所有内置曲）。新增 `gs1.patch.morph`：`warmth` / `air` / `brightness` / `width` / `softness`，每个只动三四个参数并如实返回动前动后；新增 `gs1.patch.undo`，写入可以逐步退回。音频侧：被复音上限挤掉的声部原先按**预设自己的 release** 收尾，于是「强制释放」可能几秒内什么都没释放——现在和窃音一样走 50 ms 淡出。**默认声音与 91 条预设指纹未变。**',
        '**Two more tools for external agents, wider render inputs and limits, and a fix for a force-release that did not release.** `gs1.render` now takes exactly one of a note list, a built-in song by `songId`, or a standard MIDI file as base64 — the last two turn an arrangement from tens of KB of JSON into a few KB. The render cap goes 30 -> **120 seconds** and 512 -> **4096 notes** (the old cap rejected nearly every built-in song). New `gs1.patch.morph`: `warmth` / `air` / `brightness` / `width` / `softness`, each moving three or four parameters and returning every before/after it touched; new `gs1.patch.undo` steps back through writes. On the audio side, a voice pushed out by the polyphony cap used to finish on the **patch\'s own** release, so a "force release" could free nothing for seconds; it now fades over 50 ms like a steal. **The default sound and all 91 preset fingerprints are unchanged.**',
      ],
    ],
  },
  {
    version: '2.1.7',
    date: '2026-09-26',
    kind: 'fix',
    items: [
      [
        '**修好四个能听见的毛病，并给外部宿主补上 ABI 9。** ① 音符事件处不再有爆音——分块渲染时输出缓冲只留下了最后一个子块，而块正好切在音符落下的那一帧；② 连点同一个键不再没声或只响一小截——重按会顶掉同一个键上尚未触发的旧释放；③ 被抢的声部淡出由 20 ms 加长到 50 ms，持续音被抢时不再咔哒（**本版唯一的音色变动**：只有 `futurechord` 会抢声部，它的指纹已按流程重录并写明理由）；④ 定时音符改用音频上下文的时间轴，宿主提前排好的音不再整体迟到。宿主侧新增 `gs_note_bend`（逐音弯音）与 `gs_set_tuning_note`（逐键微分音），音符事件可以带 `cents`。**另外清掉了 GitHub Code Scanning 的全部九条告警**（toast 改为交给 React 转义、数值输入的正则范围、分配器游标、CI 权限、nightly 日志），`vitest` 升到 4、`wrangler` 升到 4.139，Dependabot 的八条告警全部关闭。',
        '**Four audible defects fixed, and ABI 9 for hosts.** (1) No more click at every note event: a split block kept only its last chunk, and a block splits on exactly the frame a note lands. (2) Tapping the same key twice no longer goes silent or plays a fragment — re-pressing supersedes the untriggered old release. (3) A stolen voice fades over 50 ms instead of 20, so stealing a ringing note no longer clicks (**the release\'s only timbre change**: only `futurechord` steals a voice, and its fingerprint was re-recorded with a written reason). (4) Timed notes use the audio context\'s timeline, so a host that schedules ahead no longer runs late. Hosts gain `gs_note_bend` (per-note bend) and `gs_set_tuning_note` (per-key microtuning), and note events accept `cents`. **All nine GitHub Code Scanning alerts are closed** (React-escaped toasts, the numeric filter\'s character class, the allocator cursor, CI permissions, the nightly log), and `vitest` 4 plus `wrangler` 4.139 close all eight Dependabot advisories.',
      ],
    ],
  },
  {
    version: '2.1.6',
    date: '2026-09-16',
    kind: 'feature',
    items: [
      [
        '**采样引擎的处理器改为「压缩后发运」：首次访问要下载的东西少了约 20 KB**（那段代码里的注释与空白不再跟着上线），功能与声音一字未改。另外**给外部宿主补上了「按帧寻址的音符事件」**（`noteAt` / `noteOffAt`：可以指定**绝对帧号**，事件就落在那一帧而不是下一个渲染块边界；队列有 1024 的上限；握手消息会告知固定 **128 帧**的起声延迟），并把它写成了**对外契约文档** + 一条「文档与代码必须一致」的防漂移门禁；输入也做了校验——**省略力度按满力度**，**非有限值整条忽略**（以前缺字段会把 NaN 送进引擎，坏帧号还会被当成第 0 帧立刻发声）。**合成器默认的声音没有任何变化。**',
        '**The sampler engine\'s processor now ships minified: a first visit downloads about 20 KB less** (the comments and whitespace in that file no longer travel with it), with no change in behaviour or sound. Also, **external hosts get frame-addressed note events** (`noteAt` / `noteOffAt`: name an **absolute frame** and the note lands on exactly that frame instead of the next render-block boundary; the queue is bounded at 1024; the ready handshake reports the fixed **128-frame** voice-start latency), written up as an **external contract** with a drift gate that keeps the document and the code in step. Input is validated too: **a missing velocity means full velocity**, and **non-finite values drop the whole event** (previously a missing field could send NaN into the engine, and a malformed frame number was treated as frame 0 and sounded immediately). **The synth sounds the same by default.**',
      ],
    ],
  },
  {
    version: '2.1.5',
    date: '2026-09-16',
    kind: 'fix',
    items: [
      [
        '**修好三处「平时听不出来、一旦踩到就很怪」的问题，另外把几条「门禁存在但没人跑」的债清了。** ① `MASTER_TUNE`（主调音）以前在渲染路径被应用了两次——发 +12 半音实际响 +24（默认 0、任何工厂预设都不受影响）。② 把电平推得足够高、进到限幅器时，总线会出现一层 **k×f0 ± 40 Hz 的侧带**（约 −40 dBc）和约 1 dB 的增益纹波；限幅器现在只在信号回到上限以下才释放，侧带掉到 −89 dBc、纹波归零，而且**不触发限幅器时逐位不变**。③ 窄屏下如果页面没收到视口变化通知（WebKit 的 `setViewportSize` 就是这样），顶栏的桌面最小宽度会把页面撑出 10 px；已被一行 CSS 封住，桌面像素不变。内部方面：48 张视觉基线接进 CI（在 schedule 上报告差异，不阻塞提交）、`npm run lint` 覆盖扩到 `e2e/scripts/mcp`（清掉 125 个 error，其中两个是真缺陷）、发布清单 `SHA256SUMS` 覆盖全部保留版本、nightly 的每个引擎日志现在**边跑边落盘**（长跑中途可见，不再只有结束才知道）。**默认声音没有任何变化。**',
        '**Three problems that are inaudible until you step on them are fixed, along with a batch of "the gate exists but nobody runs it" debt.** (1) `MASTER_TUNE` was applied twice on the render path, so +12 semitones sounded +24 -- at its default of 0 nothing changes, and no factory preset uses it. (2) Pushing a voice hard enough to reach the limiter put a **k x f0 +- 40 Hz sideband comb** on the bus (around -40 dBc) with about 1 dB of gain ripple; the limiter now holds its release until the signal is back under the ceiling, which takes the sidebands to -89 dBc and the ripple to zero, and is **bit-identical whenever the limiter does not engage**. (3) At 320 px, if the page is never told the viewport changed (WebKit\'s `setViewportSize` does exactly that), a desktop-only minimum width pushed the top bar 10 px out of the page; a one-line CSS cap fixes it with desktop pixels unchanged. Internally: the 48 visual baselines now run on a CI schedule (reported, not blocking), `npm run lint` covers `e2e/scripts/mcp` (125 errors removed, two of them real defects), and the release manifest covers every retained version, and each engine\'s nightly log now lands on disk while it runs instead of only at the end. **The default sound is unchanged.**',
      ],
    ],
  },
  {
    version: '2.1.4',
    date: '2026-09-15',
    kind: 'fix',
    items: [
      [
        '**两处「说错话」的地方修好了，采样导入也更快。** 在**音色 B（实例 2）**里改效果图时，画面以前会弹回实例 1 的值——现在图编辑器跟着你正在编辑的那一层走。导入**偏长的采样**时，现在会**明确告诉你已经截断**（以前是静默地只保留开头一段）。另外采样导入快了约 **35%**（4 秒样本 108 → 80 ms，同一台机器交替 A/B 测得），门禁里每一行采样读数都没有变化。',
        '**Two things that showed you the wrong thing are fixed, and sample import is faster.** Editing the effect graph on **instance B** used to snap back to instance A\'s values -- the editor now follows the layer you are editing. Importing an **over-long sample** now **tells you it was truncated** instead of quietly keeping only the front of it. Sample import is also about **35% faster** (a 4 s sample: 108 ms to 80 ms, interleaved A/B on one machine), with every sampler gate reading unchanged.',
      ],
    ],
  },
  {
    version: '2.1.3',
    date: '2026-09-15',
    kind: 'feature',
    items: [
      [
        '**首屏更轻了：预设库与内置曲库改成「用到才下载」。** 以前无论你要不要打开它们，这两坨数据（91 条工厂预设 + 25 首内置曲目）都跟着首屏一起下载；现在它们在你**打开音色抽屉或播放器时**才取，首屏要下载的 JS 少了约 **12 KB**（gzip）。代价写清楚：首次打开这两个面板会有一瞬间的加载状态；**离线**且从未联网打开过它们时，会看到「加载失败 + 重试」。合成器的声音没有任何变化。',
        '**A lighter first screen: the preset library and the built-in songs load only when you use them.** Both used to come down with the first screen whether you opened them or not (91 factory presets, 25 songs); they are fetched when you **open the preset drawer or the player**, which takes about **12 KB gzip** off what a first visit loads up front. The cost, stated plainly: the first open of those panels shows a brief loading state, and **offline** -- if you have never opened them online -- a "load failed / retry" line instead. The synth sounds exactly as before.',
      ],
    ],
  },
  {
    version: '2.1.2',
    date: '2026-09-15',
    kind: 'feature',
    items: [
      [
        '**给外部 AI 的接口又长了一层：现在它也能「看」界面。** 在原来的离线工具之外多了一个可选的**浏览器层**：外部的智能体可以打开真实页面、点击、读文本、截图，并按白名单跑既有的视觉/性能/参数门禁——所以它不但能离线量音频，也能核实界面里到底发生了什么。**这台合成器本身没有任何变化。**',
        '**The interface for other AI agents grew a browser layer.** Alongside the offline tools there is now an optional **browser layer**: an external agent can open the real page, click, read text, take screenshots and run the whitelisted visual/performance/parameter gates, so it can check what actually happens in the interface as well as measure audio offline. **The synth itself is unchanged.**',
      ],
    ],
  },
  {
    version: '2.1.1',
    date: '2026-09-15',
    kind: 'feature',
    items: [
      [
        '**内置了一个给其它 AI 用的离线接口（MCP）。** 外部的智能体现在可以查询参数与音色、读改整套音色（**夹取会如实报告**，不静默）、导入采样与波表，把一段演奏**渲染成 WAV**，并用**本应用自己那套交叉验证过的尺子**量出结构化数字（非谐波地板、THD、峰值、最大步进）——所以它可以对着真实门禁调音色，而不是凭感觉。另有**采样导入快约 1.7 倍**（4 秒样本 130 → 78 ms，音色逐位不变）。界面只有一处小变化：**更新记录面板改为只列最近 30 条**（更早的见项目仓库），顺带让整个应用小约 79 KB。',
        '**An offline interface (MCP) for other AI agents.** An external agent can now read the parameter and patch tables, change a whole patch (clamps are **reported, not silent**), import samples and wavetables, render a performance to **WAV**, and measure it with **the same cross-checked rulers the app\'s own gates use** (non-harmonic floor, THD, peak, largest step) -- so it can tune toward a real gate instead of a feeling. Sample import is also **about 1.7x faster** (a 4 s sample: 130 ms to 78 ms, bit-identical audio). One small visible change: the **changelog panel now lists the most recent 30 releases** (earlier ones live in the repository), which takes about 79 KB off the app.',
      ],
    ],
  },
  {
    version: '2.1.0',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**内部重构：把音频测量的「尺子」抽成共用模块。** 这次没有任何声音或界面变化——但它是一个**给后续 AI 工具接口（P13）铺路**的准备动作：门禁脚本里那套在 Node 里跑真 wasm 的渲染引导、以及两把测量尺子（7 项 Blackman-Harris 与 Hann 窗探针），现在是一份**被门禁和将来的工具共用**的实现，不再是各写一份。验收标准是**门禁读数逐字节不变**（136 行输出哈希一致），也就是说这次改动**证明了它没有改变任何测量结果**。',
        '**Internal refactor: the audio rulers became a shared module.** Nothing changed in the sound or the interface -- this is groundwork for the tool interface other agents will use (P13): the harness that boots the real wasm core in Node and the two measurement rulers (the 7-term Blackman-Harris scan and the Hann-window probe) are now one implementation that both the gates and the coming tools call, instead of two copies that could drift apart. The acceptance was that **not one gate reading moves** (all 136 output lines hash-identical), so this change proves it changed no measurement.',
      ],
    ],
  },
  {
    version: '2.0.7',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**修好一批「选了却没用上」的音色与效果。** 浏览器里有一层参数范围挡在引擎前面：选**波表**会被悄悄换成噪声、选 **SEM / 共振峰 / 梳状**滤波会被换成陷波、效果槽里选**瞬态整形**实际跑的是 EQ。受影响的工厂音色共 **10 条**（4 条波表、`graphswell`、`phonk`、`robotvoice` 与 3 条 SEM 铺底）。现在这些选择真正到达引擎了——`wtorgan` 之类从「与噪声无法区分」变成正常的波表音色。另加了两道门禁（数据门禁 + 真浏览器 E2E）确保不会再发生。',
        '**A batch of choices that were selected but never reached the engine.** A parameter range in the browser sat in front of the core: picking a **wavetable** was quietly replaced by noise, a **SEM, formant or comb** filter became a notch, and choosing **transient shaping** for an effect slot actually ran the EQ. Ten factory patches were affected -- four wavetables, `graphswell`, `phonk`, `robotvoice` and the three SEM pads. Those choices now arrive: `wtorgan` and friends went from "indistinguishable from noise" to a proper wavetable tone. Two new gates (a data check and a real-browser test) keep this from happening again.',
      ],
    ],
  },
  {
    version: '2.0.6',
    date: '2026-09-14',
    kind: 'sound',
    items: [
      [
        '**整体响了约 6 dB（大致 4 倍功率）。** 以前这台合成器明显比别的软件轻——即使振荡器开满、滤波全开，峰值也只到 −19 dBFS，限幅器几乎从不工作；现在同样设置是 −13 dBFS，工厂音色、默认音色与随机音色一起抬升。代价如实说明：把**极端**素材（十几个声部全开、主音量也拉满）推得更狠时，软削波会多一些（实测 1.5% 的采样点）。想更响需要改输出级设计，而不是继续加增益——实测 +9 dB 会让 2× 抗混叠余量真的劣化。另有几条**位粉碎**类工厂音色听感会变，因为它们现在才真正开始量化。',
        '**Everything is about 6 dB louder -- roughly four times the power.** The instrument used to sit well below other software: with the oscillators at full and the filter wide open, peaks reached only -19 dBFS and the limiter almost never worked. At the same settings it now reaches -13 dBFS, and factory, default and random patches move together. One honest cost: pushing **extreme** material (a dozen voices wide open with the master up) soft-limits a little more, measured at 1.5% of samples. Going further would need an output-stage redesign rather than more gain -- +9 dB was measured to erode the 2x anti-alias margin. A few **bit-crusher** factory patches also change audibly, because they only now start quantising.',
      ],
    ],
  },
  {
    version: '2.0.5',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**修好两个「看着没问题、用起来不对」的毛病。** ①**Crushed Sub** 这个音色其实几乎没声音——它的位粉碎步长比信号本身还大，每一个采样都被量化成零，只剩 10% 的干声漏出来；现在是真正的 6 bit 粉碎，低频回来了。②导入曲目现在**按文件内容判断格式**，不再只看扩展名：文件名里没有 `.mid` 的 MIDI 以前会被直接拒掉（提示「无法识别的文件格式」），现在能正常导入。',
        '**Two things that looked fine until you used them.** (1) The **Crushed Sub** patch was effectively silent: its bit-crusher step was larger than the signal itself, so every sample quantized to zero and only 10% of the dry path leaked through. It is a real 6-bit crush now and the low end is back. (2) Importing a track now decides the format from the **file\'s content** instead of its name -- a MIDI file whose name lacks `.mid` used to be refused outright ("unrecognised file format") and now imports normally.',
      ],
    ],
  },
  {
    version: '2.0.4',
    date: '2026-09-14',
    kind: 'sound',
    items: [
      [
        '**导入的采样再干净一档。** 高音区的折回杂音从 −70 dB 降到 **−86 dB**，而且把上一版为压杂音牺牲掉的**高音亮度也拿回来了**——采样弹到原音以上一个八度时不再发闷。顺带修掉一个偶发、还随调用顺序变化的插值错位（相位表少了最后一行，约每 1024 个样本错用一次核）。导入速度没有变慢，反而略快。',
        '**Imported samples got cleaner again.** The folded-back grit in the high register drops from -70 dB to **-86 dB**, and the **brightness the last version traded away comes back** -- a sample played an octave above its root is no longer dull. Also fixed an intermittent interpolation slip that changed with call order: the phase table was missing its last row, so roughly one sample in 1024 used the wrong kernel. Importing is not slower; it is slightly faster.',
      ],
    ],
  },
  {
    version: '2.0.3',
    date: '2026-09-14',
    kind: 'feature',
    items: [
      [
        '**新增教学与练习模式。** 选一个音阶或和弦，目标音会在键盘上高亮；弹一遍就给出**可量化的评分**——命中率、音准、节奏偏差和 0–100 的总分。评分规则是写下来、可以手算复核的，不是黑箱。这个面板**按需加载**，所以从没打开过它的人不会为此多下载任何东西。',
        '**New teaching and practice mode.** Pick a scale or a chord and the target notes light up on the keyboard; play a take and it scores it -- hit rate, intonation, timing deviation and an overall 0-100. The scoring rule is written down and can be checked by hand rather than being a black box. The panel loads on demand, so anyone who never opens it downloads nothing for it.',
      ],
    ],
  },
  {
    version: '2.0.2',
    date: '2026-09-14',
    kind: 'feature',
    items: [
      [
        '**新增 10 个工厂音色和 5 首曲子。** 新音色专门展示双滤波、位粉碎、过采样与图内调制这几项能力；曲库扩到 25 首，全部公版并标注来源。顺带修好更新横幅：**它现在报的是「将要安装的版本」**，而不是页面正在跑的那个——回滚之后那条提示曾经指向的就是被回滚掉的版本。',
        '**Ten new factory patches and five more songs.** The patches exist to show off the dual filter, the bit crusher, oversampling and in-graph modulation; the library grows to 25 tracks, all public domain and each labelled with its source. Also fixed: the update banner now names **the version it is about to install** rather than the one the page is running -- after a rollback that notice used to point at the very version being rolled back.',
      ],
    ],
  },
  {
    version: '2.0.1',
    date: '2026-09-14',
    kind: 'sound',
    items: [
      [
        '**导入的采样音色更干净了**：高音区的折回杂音从 −33 dB 降到 **−70 dB**——这也是采样器「逐级抽取」那个老问题的真正修复。副作用如实说明：把采样弹得比原音略高时，亮度会比上一版窄一点。另外修好了 **Safari / Firefox 里点不中连线**的问题（虚线描边的命中区在 Gecko/WebKit 上会漏掉一段）。工厂预设与默认音色未变。',
        '**Imported samples sound cleaner.** The folded-back grit in the high register drops from -33 dB to **-70 dB**, which is the real fix for how the sampler decimated its levels. One honest side effect: playing a sample a little above its root sounds slightly less bright than the last version. Also fixed **wires being unclickable in Safari and Firefox**, where the hit area of a dashed stroke has gaps. No factory preset or default voice moved.',
      ],
    ],
  },
  {
    version: '2.0.0',
    date: '2026-09-14',
    kind: 'feature',
    items: [
      [
        '**v2.0.0：创作与工作流二期完成。** 现在可以同时保存**多套工程**（切换、复制、打标签、快照恢复），并把它们导入导出成 `.gs1proj` 文件；存储空间不足时操作会被取消，而**当前正在做的东西不会丢**。内置曲库**清掉了全部仍在版权保护期内的曲目**（换成公版作品或本站原创编配），每首曲子都标注**来源与许可**；导入自己的 MIDI 或工程文件时，若文件损坏会**说明具体是哪一种问题**。',
        '**v2.0.0: the writing-and-workflow phase is done.** You can keep **several projects** side by side -- switch, duplicate, tag, restore a snapshot -- and import or export them as `.gs1proj` files; if storage runs out the operation is cancelled and **your current work is kept**. The built-in library **no longer contains any in-copyright works** (they are replaced with public-domain pieces or arrangements of our own), every track now shows its **source and licence**, and importing your own MIDI or project file says **which** kind of damage made it refuse.',
      ],
    ],
  },
  {
    version: '1.113.0',
    date: '2026-09-14',
    kind: 'sound',
    items: [
      [
        '**高音区更干净。** 波表音色在高音区原本有一层"沙"——那是插值读表的折回成分（非谐波能量 −26…−47 dB），现在**最差 −98 dB**；导入的采样音色也一并更干净（−30 → −33 dB，这条受录音自身带宽限制，已如实记录）。用到波表的 4 个工厂预设音色会有轻微变化，其余 77 个在百分之一 dB 以内，默认音色不受影响。内部同时加入了发布版本保留 + 一键回滚，以及 nightly 的平台矩阵报告（对使用者不可见）。',
        '**Cleaner high notes.** Wavetable voices carried a layer of grit up high -- the folded-back products of reading the tables with interpolation, at -26...-47 dB of non-harmonic energy -- and that now measures a worst case of **-98 dB**. Imported samples are cleaner too (-30 -> -33 dB, limited by the recording\'s own bandwidth, which is written down honestly). Four factory presets that use wavetables change slightly, the other 77 stay within a hundredth of a dB, and the default voice is untouched. Internally this also brings release retention with one-command rollback and a nightly platform-matrix report, neither visible in the app.',
      ],
    ],
  },
  {
    version: '1.112.0',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**修掉一声很罕见的爆音。** 高音区某些音符在起音的瞬间会有一次整级错误的修正，听起来是一声短促的爆音（实测约每 150 次新起音出现 1 次）。除此之外整段波形**逐字节不变**，工厂预设与音量都没有改动。',
        '**Fixed a crackle that only showed up rarely.** In the high register, a few notes got one full-scale correction error the moment they started, which sounds like a short crackle (measured: about one fresh note in 150). Every other phase is **byte-for-byte** unchanged, and no factory preset or level moved.',
      ],
    ],
  },
  {
    version: '1.111.0',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**内部维护版：声音与界面没有任何变化。** 新增了波表/采样音源在高音区的回归门禁，并如实登记一个**已知边界**：这类音色在高音区的非谐波能量高于普通振荡器路径（要修就得改变它们的音色，所以留到单独一批再动）。引擎与上一版**逐字节相同**。',
        '**Internal maintenance release: nothing changed in the sound or the interface.** Added a regression gate for the wavetable and sampler sources in the high register, and recorded a **known boundary**: up there those sources carry more non-harmonic energy than the ordinary oscillator path does (fixing it means changing how they sound, so it is left to a batch of its own). The engine is **byte-for-byte** the previous build.',
      ],
    ],
  },
  {
    version: '1.110.0',
    date: '2026-09-14',
    kind: 'feature',
    items: [
      [
        '**启动更快**：首屏要下载的 JavaScript 少了约 **11 KB**（面板文案改为打开面板时才加载），第一次打开和弱网下最明显。面板文案没到之前不会闪出占位键名，切换语言也不会先显示另一种语言再纠正。声音引擎与上一版**逐字节相同**。发布流程另加一道门禁：首屏可交互时间超标会直接中止发布（内部）。',
        '**Starts faster.** The first screen downloads about **11 KB** less JavaScript (panel copy now loads when its panel opens), which shows up most on the first visit and on slow connections. A panel never flashes placeholder key names before its copy arrives, and switching language never paints one language and then corrects itself. The audio engine is **byte-for-byte** the previous build. Publishing also gained a gate that aborts a release when first-interactive time regresses (internal).',
      ],
    ],
  },
  {
    version: '1.109.0',
    date: '2026-09-14',
    kind: 'feature',
    items: [
      [
        '**片段编排更好用**：片段里能**直接改音符**（含新的多选批量编辑，每次编辑一个撤销步），可以把片段**复制到另一层**，还能把片段存成**模板**再套用到任意层（放在工作区，不进音色/分享码）。跨层复制与「逐个音符复制再折叠」的结果**逐位一致**，副本与模板都**不共享状态**。另修好上一版里被误删的 2× 预设指纹门禁（内部）。',
        '**Clip arrangement got easier.** Notes can be edited **inside** a clip (including the new multi-select batch edits, one undo step each), a clip can be **copied onto another layer**, and a clip can be saved as a **template** and applied to any layer (kept in the workspace, not in the patch or the share code). The copy is **bit-for-bit** what copying the notes by hand produces, and neither copies nor templates share state. Also restored the 2x preset-fingerprint gate the previous release dropped (internal).',
      ],
    ],
  },
  {
    version: '1.108.0',
    date: '2026-09-14',
    kind: 'fix',
    items: [
      [
        '**回归门禁补强**：视觉基线 20 → **48 张**（更新横幅、take 行、滤波串联/并联、过采样指示灯、图模板、路由图调制线；深浅 × 手机/桌面），并暴露一个真相——**这批基线此前已经过期、套件本来就是红的**（10 张补录）。预设指纹现在同时覆盖 **1× 与 2×**（81 × 2）。应用未变：wasm 与上一版**逐字节相同**。',
        '**Regression gates widened.** Visual baselines 20 -> **48** (banner, take row, serial/parallel filter, oversampling LED, template picker, modulation wire; dark/light x desktop/phone), which also surfaced that they had gone stale and the suite was **already red** (ten re-recorded). Preset fingerprints now cover **1x and 2x** (81 x 2). The app is unchanged: the wasm is **byte-for-byte** the previous build.',
      ],
    ],
  },
  {
    version: '1.107.0',
    date: '2026-09-13',
    kind: 'feature',
    items: [
      [
        '**卷帘可以多选了**：框选、Ctrl 点选、Shift 范围选、全选，然后整组批量操作——移动、复制/粘贴、缩放、量化、力度、删除，**每次编辑一个撤销步**。键盘方向键微移（Shift 一个八度），手机多了「多选」开关与批量按钮。跨层拖拽会明确提示「暂不支持」而不是静默丢音。',
        '**Multi-select in the roll.** Marquee, Ctrl-click, Shift-range and select-all, then act on the group: move, copy/paste, scale, quantise, velocity, delete — **each edit is one undo step**. Arrow keys nudge (Shift for an octave), and phones get a multi-select toggle plus batch buttons. Dragging across layers says so instead of silently losing the notes.',
      ],
    ],
  },
  {
    version: '1.106.0',
    date: '2026-09-13',
    kind: 'feature',
    items: [
      [
        '**图模式的失真节点也能开 2× 过采样了**：以前只有链模式的 DRIVE 会过采样，路由图刻意不参与——因为并联支路没有逐节点延迟补偿会错相。现在图里的 DRIVE 节点在 2× 下跑，并由逐节点补偿把并联支路与干路重新对齐：离格混叠从 −33.4 dB 降到 **−59.5 dB（−26 dB）**，延迟如实上报为 **62 样本 / 1.29 ms**；开着时图输出与链模式**逐位一致**，关掉时逐字节不变。',
        '**Graph-mode distortion nodes can run at 2x too.** Only the chain\'s DRIVE used to oversample; the routing graph deliberately sat it out, because without per-node delay compensation its parallel branches would drift out of phase. The graph\'s DRIVE node now runs at 2x with per-node compensation realigning every branch and the dry path: its off-grid aliasing drops from -33.4 dB to **-59.5 dB (-26 dB)**, the latency is reported honestly as **62 samples / 1.29 ms**, and with the switch off the graph renders byte-for-byte what it did before.',
      ],
    ],
  },
  {
    version: '1.105.0',
    date: '2026-09-13',
    kind: 'feature',
    items: [
      [
        '**包体小了一大截**：wasm 内核接入 `wasm-opt -Oz` 优化，两个核的**未压缩体积降了 31%/35%**，整个应用从 **1719 KB 降到 1523 KB（−196 KB，约 −11%）**；测试里首屏可交互时间约 1.0 s（三次取最快）。构建脚本取不到该工具时会打印原因并跳过，**绝不因此构建失败**；优化前后音频输出**逐字节相同**（三个指纹一字未动）。',
        '**The bundle got much smaller.** The wasm cores now go through `wasm-opt -Oz`, which cuts their uncompressed size by 31%/35% and takes the whole app from **1719 KB to 1523 KB (-196 KB, about -11%)**; first-interactive in the test suite measured about 1.0 s at best. The build prints a reason and skips the step if the tool is missing rather than failing, and the optimised cores render **byte-identical** audio (all three fingerprints unchanged).',
      ],
    ],
  },
  {
    version: '1.104.0',
    date: '2026-09-13',
    kind: 'feature',
    items: [
      [
        '**录音 take 更好用了**：take 可以**改名**（一个撤销步），可以 **A/B 试听**两个 take（键盘 A/B，播放位置不变，停止回到原来的），合并新增**覆盖**策略（同时间窗内更新的 take 覆盖旧的，原来只有并集）。另外修掉一个一直沉默的坑：**折叠成片段的层切 take 听感不会变**——现在会明确拒绝并提示「take 仅作素材」，不再让人以为切换生效了。',
        '**Recorded takes are easier to work with.** A take can be **renamed** (one undo step) and **A/B auditioned** against another (keys A/B, playhead preserved, stopping returns to the first), and merging gained an **overwrite** strategy (a newer take replaces the older material in the same time window, alongside the existing union). A silent trap is fixed too: on a layer that has been folded into clips, switching takes used to change nothing; it is now refused with "takes are material only" instead of pretending it worked.',
      ],
    ],
  },
  {
    version: '1.103.0',
    date: '2026-09-13',
    kind: 'feature',
    items: [
      [
        '**效果参数现在可以按节点覆盖**：路由图 6 个效果节点各自能覆盖自己的参数（延迟、混响、粉碎、EQ、drive 等，每个效果最多 4 个），不再出现「两个同类节点共用一组参数」。覆盖随分享码、`.gs1song` 与图模板携带，旧码仍可读；新增 8 条覆盖调制总线，可与既有图内调制同时把 8 个槽交给 LFO/包络。**不覆盖时与之前逐位相同。**顺带修好卡片拖拽（标题行在 Chromium 上高度为 0，此前一直没生效）。',
        '**Effect parameters can now be overridden per node.** The graph\'s six effect nodes each carry their own values (delay, reverb, crusher, EQ, drive, … up to four per effect), so two nodes of the same kind no longer share one set. Overrides travel with the share code, `.gs1song` and graph templates, and old codes still load; eight new override-modulation buses can hand eight slots to the LFOs/envelope at once alongside the existing in-graph modulation. **With nothing overridden the render is bit-for-bit what it was.** A side fix: dragging a node card works for the first time — its title row measured zero height in Chromium.',
      ],
    ],
  },
];

/** The version this build reports. */
export const CURRENT_VERSION = __APP_VERSION__;

export function releaseDateLabel(date: string, lang: 'zh' | 'en'): string {
  const [y, m, d] = date.split('-');
  return lang === 'zh' ? `${y} 年 ${Number(m)} 月 ${Number(d)} 日` : `${y}-${m}-${d}`;
}
