/**
 * Dev-only visual harness for the Dating Story stage (spec §12). Mounts the REAL `GalgameStage` and the REAL
 * `Composer` inside `.k-shell > .k-col-center` with a `.k-topbar` stub, seeds the zustand store directly (no
 * network), drives a scenario and writes bounding-box metrics into `<pre id="metrics">`. Driven by
 * `scripts/visual-galgame.mjs`; never part of the production build.
 *
 * Two layers: the top-level page is a "host" that creates an `<iframe>` of the device viewport size (so viewport
 * media queries and `vh` see the device width, even though headless Chrome's `--dump-dom` window is ≥500px wide),
 * and the same page with `inner=1` inside it renders the app. `frame=0` renders the app directly in the window.
 */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { MemoryPolicy, MemoryProposal, Segment } from '@kesoku/protocol';
import { UiIcon, modeMeta, setUiLanguage, t as tRaw, type LanguageSetting, type TranslationParams } from '@kesoku/ui';
import '@kesoku/ui/tokens.css';
import '@kesoku/ui/components.css';
import '@kesoku/hud/hud.css';
import '../../src/app/global.css';
import '../../src/features/modes/modes.css';
import '../../src/features/cards/cards.css';
import { GalgameStage } from '../../src/features/modes/galgame/GalgameStage';
import { Composer } from '../../src/features/session/Composer';
import { actions, useStore, type ComposerPick, type MediaEntry } from '../../src/lib/store';
import type { ChatItem, StreamPreview } from '../../src/lib/types';
import type { CardContext, MediaRef } from '../../src/features/cards/types';

const t = tRaw as unknown as (key: string, params?: TranslationParams) => string;

// ───────────────────────── params ─────────────────────────

const qs = new URLSearchParams(location.search);
const num = (k: string, d: number) => {
  const v = Number(qs.get(k));
  return Number.isFinite(v) && qs.get(k) !== null && qs.get(k) !== '' ? v : d;
};
const P = {
  vw: num('vw', 390),
  vh: num('vh', 844),
  st: num('st', 0),
  sb: num('sb', 0),
  kb: num('kb', 0),
  mw: 0,
  theme: qs.get('theme') === 'light' ? 'light' : 'dark',
  lang: (['zh-CN', 'en', 'ja'].includes(qs.get('lang') ?? '') ? qs.get('lang') : 'zh-CN') as LanguageSetting,
  scenario: qs.get('scenario') || 'rest',
  autoHeight: qs.get('autoHeight') === '1',
  inner: qs.get('inner') === '1',
  frame: qs.get('frame') !== '0',
};
P.mw = Math.max(P.vw, num('mw', P.vw));
const frameH = Math.max(200, P.vh - P.kb);

// ───────────────────────── host (device frame) ─────────────────────────

function runHost() {
  document.documentElement.dataset.theme = P.theme;
  const body = document.body;
  body.style.cssText = 'margin:0;background:#1b1d22;overflow:hidden;';
  const root = document.getElementById('root')!;
  root.style.cssText = 'display:none';
  const out = document.getElementById('metrics')!;
  const frame = document.createElement('iframe');
  const src = new URL(location.href);
  src.searchParams.set('inner', '1');
  frame.src = src.toString();
  frame.title = 'device';
  frame.style.cssText = `position:absolute;left:0;top:0;border:0;display:block;width:${P.mw}px;height:${frameH}px;background:#000;`;
  body.appendChild(frame);
  if (P.kb > 0) {
    const kb = document.createElement('div');
    kb.style.cssText = `position:absolute;left:0;top:${frameH}px;width:${P.mw}px;height:${P.kb}px;background:#3a3d44;`;
    body.appendChild(kb);
  }
  window.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; ok?: boolean; json?: string } | null;
    if (!d || d.type !== 'gg-harness') return;
    out.textContent = d.json ?? '';
    if (d.ok) document.documentElement.dataset.ready = '1';
    else document.documentElement.dataset.ready = 'error';
  });
}

// ───────────────────────── inline media (no binaries) ─────────────────────────

function hashOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Portrait-orientation scene illustration: dusk street, a figure whose head sits near 24% height. */
function cgSvg(key: string): string {
  const h = hashOf(key);
  const hue = h % 360;
  const W = 900;
  const H = 1350;
  const win: string[] = [];
  for (let i = 0; i < 28; i++) {
    const x = 40 + ((h >> (i % 24)) % 9) * 92 + (i % 3) * 7;
    const y = 520 + (i % 7) * 70;
    win.push(`<rect x="${x}" y="${y}" width="34" height="44" rx="4" fill="hsl(${(hue + 40) % 360} 90% 72%)" opacity="${0.35 + (i % 4) * 0.15}"/>`);
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 28%)"/>` +
    `<stop offset=".55" stop-color="hsl(${(hue + 30) % 360} 60% 52%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360} 40% 18%)"/></linearGradient>` +
    `<radialGradient id="g" cx=".5" cy=".3" r=".6"><stop offset="0" stop-color="#fff" stop-opacity=".35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>` +
    `<rect width="${W}" height="${H}" fill="url(#s)"/><rect width="${W}" height="${H}" fill="url(#g)"/>` +
    `<rect x="0" y="470" width="${W}" height="560" fill="hsl(${hue} 25% 16%)" opacity=".85"/>${win.join('')}` +
    `<rect x="0" y="1030" width="${W}" height="320" fill="hsl(${hue} 20% 10%)"/>` +
    `<ellipse cx="450" cy="1180" rx="260" ry="40" fill="#000" opacity=".35"/>` +
    `<path d="M300 1180 C300 760 360 520 450 520 C540 520 600 760 600 1180 Z" fill="hsl(${(hue + 200) % 360} 30% 30%)"/>` +
    `<circle cx="450" cy="330" r="120" fill="hsl(28 45% 78%)"/>` +
    `<path d="M325 330 C325 170 575 170 575 330 C560 250 340 250 325 330 Z" fill="hsl(${(hue + 220) % 360} 35% 22%)"/>` +
    `<rect x="402" y="440" width="96" height="90" rx="30" fill="hsl(28 45% 74%)"/>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** Landscape 16:9 multi-person scene illustration: 3 distinct side-by-side figures with left/right edge markers. */
function cgWideSvg(key: string): string {
  const h = hashOf(key);
  const hue = h % 360;
  const W = 1600;
  const H = 900;
  const figs = [
    { cx: 320, coat: (hue + 140) % 360, hair: (hue + 190) % 360 },
    { cx: 800, coat: (hue + 210) % 360, hair: (hue + 250) % 360 },
    { cx: 1280, coat: (hue + 290) % 360, hair: (hue + 320) % 360 },
  ];
  const people = figs
    .map(
      (f) =>
        `<ellipse cx="${f.cx}" cy="760" rx="140" ry="26" fill="#000" opacity=".32"/>` +
        `<path d="M${f.cx - 105} 760 C${f.cx - 105} 500 ${f.cx - 60} 375 ${f.cx} 375 C${f.cx + 60} 375 ${f.cx + 105} 500 ${f.cx + 105} 760 Z" fill="hsl(${f.coat} 38% 36%)"/>` +
        `<circle cx="${f.cx}" cy="245" r="78" fill="hsl(28 48% 79%)"/>` +
        `<path d="M${f.cx - 82} 245 C${f.cx - 82} 135 ${f.cx + 82} 135 ${f.cx + 82} 245 C${f.cx + 70} 190 ${f.cx - 70} 190 ${f.cx - 82} 245 Z" fill="hsl(${f.hair} 42% 24%)"/>` +
        `<rect x="${f.cx - 30}" y="318" width="60" height="65" rx="20" fill="hsl(28 45% 74%)"/>`,
    )
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<defs><linearGradient id="ws" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 52% 26%)"/>` +
    `<stop offset=".58" stop-color="hsl(${(hue + 28) % 360} 58% 48%)"/><stop offset="1" stop-color="hsl(${(hue + 56) % 360} 38% 18%)"/></linearGradient></defs>` +
    `<rect width="${W}" height="${H}" fill="url(#ws)"/>` +
    `<rect x="0" y="640" width="${W}" height="260" fill="hsl(${hue} 24% 12%)" opacity=".88"/>` +
    `<rect x="24" y="24" width="28" height="${H - 48}" rx="8" fill="hsl(${(hue + 90) % 360} 85% 65%)" opacity=".85"/>` +
    `<rect x="${W - 52}" y="24" width="28" height="${H - 48}" rx="8" fill="hsl(${(hue + 90) % 360} 85% 65%)" opacity=".85"/>` +
    people +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function portraitSvg(key: string): string {
  const hue = hashOf(key) % 360;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="400" viewBox="0 0 320 400">` +
    `<rect width="320" height="400" fill="hsl(${hue} 45% 62%)"/>` +
    `<path d="M40 400 C40 290 100 250 160 250 C220 250 280 290 280 400 Z" fill="hsl(${(hue + 180) % 360} 35% 32%)"/>` +
    `<circle cx="160" cy="170" r="78" fill="hsl(28 45% 80%)"/>` +
    `<path d="M80 170 C80 70 240 70 240 170 C230 115 90 115 80 170 Z" fill="hsl(${(hue + 210) % 360} 40% 24%)"/>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** 0.4 s of silence as an 8 kHz / 8-bit mono WAV data URL. */
function silentWav(): string {
  const n = 3200;
  const bytes = new Uint8Array(44 + n);
  const dv = new DataView(bytes.buffer);
  const str = (o: number, s: string) => [...s].forEach((c, i) => bytes[o + i] = c.charCodeAt(0));
  str(0, 'RIFF');
  dv.setUint32(4, 36 + n, true);
  str(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true);
  dv.setUint32(28, 8000, true);
  dv.setUint16(32, 1, true);
  dv.setUint16(34, 8, true);
  str(36, 'data');
  dv.setUint32(40, n, true);
  bytes.fill(128, 44);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return 'data:audio/wav;base64,' + btoa(bin);
}

function stickerSvg(key: string): string {
  const hue = hashOf(key) % 360;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">` +
    `<rect width="320" height="320" rx="44" fill="hsl(${hue} 70% 82%)"/>` +
    `<circle cx="160" cy="150" r="88" fill="hsl(28 50% 84%)"/>` +
    `<circle cx="130" cy="142" r="10" fill="#231f20"/><circle cx="190" cy="142" r="10" fill="#231f20"/>` +
    `<path d="M135 178 Q160 202 185 178" fill="none" stroke="#d94f70" stroke-width="8" stroke-linecap="round"/>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function resolveLocal(ref: MediaRef): string | null {
  const key = ref.ref || ref.object || ref.placeholder_id || ref.url || '';
  if (key.startsWith('cg-wide/')) return cgWideSvg(key);
  if (key.startsWith('cg/')) return cgSvg(key);
  if (key.startsWith('portrait/')) return portraitSvg(key);
  if (key.startsWith('stickers/')) return stickerSvg(key);
  if (key.startsWith('voice/')) return silentWav();
  return null;
}

// ───────────────────────── fixtures ─────────────────────────

const SID = 'harness-session';
const ROLE = 'Mio';
const T0 = Date.now() - 600_000;
const sender = { name: 'mio', role_id: 'mio', display_name: ROLE };

const NARRATION = [
  '傍晚的商店街亮起了一盏盏暖黄色的灯。雨刚停，石板路上还留着细小的水洼，倒映着招牌的光。',
  'Mio 抱着一摞刚买的旧书从书店里走出来，看见你站在屋檐下，脚步明显顿了一下。她把书往怀里收了收，像是在犹豫要不要先开口。远处传来电车经过的声音。',
];
const JA_NOTE = 'あ、来(き)てたんだ…。ちょうど今(いま)、あなたのこと考(かんが)えてたところだったの。';
const JA_PLAIN = 'あ、来てたんだ…。ちょうど今、あなたのこと考えてたところだったの。';
const ZH = '啊，你来了啊……我刚才正好在想你的事呢。要不要一起走一段路？';
const CHOICES = [
  '「嗯，在等你」',
  '帮她拿书',
  '「这些书都是你买的？」',
  '提议一起去车站对面那家新开的书店看看，顺便找个安静的地方坐下来喝杯热可可，聊聊她最近在读的小说',
  '换个话题（重新生成选项）',
];
const LONG_CHOICES = [
  '轻轻接过她怀里最上面的那几本书，告诉她雨后的路很滑，让她走在屋檐下面，自己走在外侧',
  '「我也刚到，没等多久」——其实已经在这里站了二十分钟，但不想让她觉得有负担',
  '问她今天买的是什么书，顺便说起自己小时候也很喜欢在这条街上的旧书店里待一整个下午',
  '提议一起去车站对面那家新开的书店看看，顺便找个安静的地方坐下来喝杯热可可，聊聊她最近在读的小说',
  '什么也不说，只是撑开伞走到她身边，等她自己决定要往哪边走（重新生成选项）',
];

const cgSeg = (ref: string): Segment => ({ type: 'file', ref, mime: 'image/png', name: 'scene.png' });
const textSeg = (markdown: string): Segment => ({ type: 'text', markdown });
const lineSeg = (ja: string, ja_plain: string, zh: string, voice?: string): Segment => ({
  type: 'bilingual',
  ja,
  ja_plain,
  zh,
  speaker: ROLE,
  ...(voice ? { voice: { ref: voice, duration_ms: 3400 } } : {}),
});
const questionSeg = (o: Partial<Extract<Segment, { type: 'question' }>> & { choices: string[] }): Segment => ({
  type: 'question',
  prompt: '你会怎么回应？',
  multi: false,
  question_message_id: 'q-final',
  ...o,
});

type FixtureName = 'primary' | 'primary-wide' | 'long' | 'multi' | 'portrait' | 'reading' | 'short' | 'sticker';

function finalSegments(name: FixtureName, busy: boolean): Segment[] {
  const head: Segment[] = [cgSeg(name === 'primary-wide' ? 'cg-wide/scene-2' : 'cg/scene-2')];
  const story: Segment[] = [textSeg(NARRATION[0]), textSeg(NARRATION[1]), lineSeg(JA_NOTE, JA_PLAIN, ZH, 'voice/line-1')];
  const tail: Segment[] = busy ? [{ type: 'file', placeholder_id: 'ph-cg-next', mime: 'image/png', name: 'next.png' }] : [];
  switch (name) {
    case 'primary':
    case 'primary-wide':
      return [...head, ...story, questionSeg({ choices: CHOICES }), ...tail];
    case 'short':
      return [...head, textSeg('雨停了，风里还有一点书店纸张的味道。'), questionSeg({ choices: CHOICES }), ...tail];
    case 'sticker':
      return [
        ...head,
        textSeg('她轻轻笑了一下，歪着头看你。'),
        { type: 'file', ref: 'stickers/01_smile.gif', mime: 'image/gif', name: '01_smile.gif' },
        questionSeg({ choices: CHOICES }),
        ...tail,
      ];
    case 'long':
      return [...head, ...story, questionSeg({ choices: LONG_CHOICES }), ...tail];
    case 'multi': {
      const choices = ['夸她今天的发夹很好看', '问她借一本书', '约她周末去看展', '送她回家', '保持沉默'];
      return [
        ...head,
        ...story,
        questionSeg({
          prompt: '选择最多两项行动',
          choices,
          multi: true,
          max: 2,
          choice_items: choices.map((value, i) => ({
            value,
            ...(i === 1 ? { subtitle: '她最近在读推理小说' } : {}),
            ...(i < 2 ? { group: '对话' } : i < 4 ? { group: '行动' } : {}),
          })),
        }),
        ...tail,
      ];
    }
    case 'portrait': {
      const names = ['Mio', 'Rin', 'Hana', 'Sora', 'Yui'];
      return [
        ...head,
        ...story,
        questionSeg({
          prompt: '这次和谁一起去书店？',
          choices: names,
          layout: 'character_grid',
          choice_items: [
            ...names.map((value, i) => ({ value, name: value, subtitle: ['同班同学', '学妹', '书店店员', '青梅竹马', '社团前辈'][i], avatar: `portrait/${i + 1}` })),
          ],
        }),
        ...tail,
      ];
    }
    case 'reading': {
      const paras: Segment[] = [];
      const extra = [
        '你们沿着河边慢慢走着，Mio 偶尔会停下来，指着对岸某扇亮着灯的窗户，说那里以前是一家很老的唱片店。',
        '风从河面吹过来，带着一点潮湿的凉意。她把围巾往上拉了拉，只露出一双眼睛，看起来比平时安静许多。',
        '路过便利店的时候，她忽然说想吃关东煮，然后又摇摇头，说还是算了，晚饭吃得有点多。',
        '桥上的路灯一盏接一盏地亮起来，把你们的影子拉得很长。她踩着影子走，像小孩子一样数着步数。',
        '快到车站的时候，她放慢了脚步，好像有什么话想说，但最后只是抬头看了一眼天空。',
        '「明天也会下雨吗？」她小声地问，又像是在问自己。',
      ];
      for (const p of [...NARRATION, ...extra]) paras.push(textSeg(p));
      return [
        ...head,
        ...paras,
        lineSeg('ねえ、今日(きょう)はありがとう。なんだか、久(ひさ)しぶりにちゃんと話(はな)せた気(き)がする。', 'ねえ、今日はありがとう。なんだか、久しぶりにちゃんと話せた気がする。', '呐，今天谢谢你。总觉得好久没有这样好好聊过天了。'),
        textSeg('她说完便低下头，耳朵有点红。电车进站的广播在远处响起。'),
        lineSeg('また…誘(さそ)ってもいい？', 'また…誘ってもいい？', '下次……还可以约你吗？', 'voice/line-2'),
        textSeg('你还没来得及回答，她已经笑着跑向了检票口，回头朝你挥了挥手。'),
        lineSeg('じゃあね！気(き)をつけて帰(かえ)ってね。', 'じゃあね！気をつけて帰ってね。', '那拜拜啦！路上小心哦。'),
        questionSeg({ choices: CHOICES }),
      ];
    }
  }
}

function rawStream(): string {
  return `${NARRATION.join('\n\n')}\n\n\`\`\`bilingual\nspeaker: ${ROLE}\nja: 「${JA_PLAIN}」\nzh: ${ZH}\n\`\`\`\n`;
}

function historyItems(): ChatItem[] {
  return [
    {
      key: 'a0',
      kind: 'assistant',
      message_id: 'a0',
      turn_id: 't0',
      ts: T0,
      sender,
      segments: [
        cgSeg('cg/scene-1'),
        textSeg('（上一段）放学后的走廊空荡荡的，夕阳从窗外斜斜地照进来。'),
        lineSeg('今日(きょう)、一緒(いっしょ)に帰(かえ)らない？', '今日、一緒に帰らない？', '今天，要不要一起回去？'),
        { type: 'question', prompt: '', multi: false, question_message_id: 'q-old', choices: ['好啊', '今天有点事'] },
      ],
      picked: ['好啊'],
    },
    { key: 'u1', kind: 'user', message_id: 'u1', ts: T0 + 60_000, text: '好啊', status: 'sent', reply_to_question: 'q-old' },
  ];
}

function finalItem(name: FixtureName, busy: boolean): ChatItem {
  return { key: 'a1', kind: 'assistant', message_id: 'a1', turn_id: 'u1', ts: T0 + 120_000, sender, segments: finalSegments(name, busy) };
}

function sceneFile(busy: boolean): Record<string, unknown> {
  return busy
    ? {
        location: '车站前那条老商店街尽头的小书店二楼靠窗的位置',
        clock: '18:40',
        marks: [{ id: 'm1', text: '约定的时间', expires_at: Date.now() + 25 * 60_000, until_type: 'time' }],
      }
    : { location: '车站前商店街', clock: '18:40' };
}

const PROPOSAL: MemoryProposal = {
  proposal_id: 'p1',
  session_id: SID,
  turn_id: 'u1',
  message_id: 'a1',
  role: 'mio',
  source_mode: 'galgame',
  ops: [{ file: 'memory/likes.md', section: 'Likes', text: '下雨天喜欢去安静的旧书店', tags: [] }],
  status: 'pending',
  created_at: Date.now() / 1000,
  expires_at: Date.now() / 1000 + 86_400,
};

// ───────────────────────── scenarios ─────────────────────────

interface Scenario {
  fixture: FixtureName;
  busy?: boolean;
  /** Stream the final turn through `previews` before `message.final` (default true). */
  stream?: boolean;
  /** Stay in live streaming state without settling `message.final`. */
  streamOnly?: boolean;
  /** Enable auto-height textbox setting for this scenario. */
  autoHeight?: boolean;
  /** Stage a pick on choice 0 after settle (as StageChoices would). */
  pick?: boolean;
  /** Steps after settle. */
  after?: Array<'cta' | 'pickRow' | 'pickPortrait' | 'expand' | 'policy' | 'hideUi' | 'toSpeechPage' | 'toStickerPage'>;
  waiting?: boolean;
}

const SCENARIOS: Record<string, Scenario> = {
  rest: { fixture: 'primary' },
  'rest-auto-height': { fixture: 'short', stream: false, autoHeight: true },
  'rest-landscape': { fixture: 'primary-wide' },
  'pure-cg-landscape': { fixture: 'primary-wide', after: ['hideUi'] },
  'speech-page': { fixture: 'primary', after: ['toSpeechPage'] },
  sticker: { fixture: 'sticker', stream: false, after: ['toStickerPage'] },
  streaming: { fixture: 'primary', streamOnly: true },
  'rest-pick': { fixture: 'primary', pick: true },
  'rest-busy': { fixture: 'primary', pick: true, busy: true },
  choosing: { fixture: 'primary', after: ['cta'] },
  'choosing-pick': { fixture: 'primary', after: ['cta', 'pickRow'] },
  'choosing-long': { fixture: 'long', after: ['cta'] },
  multi: { fixture: 'multi', after: ['cta', 'pickRow'] },
  portrait: { fixture: 'portrait', after: ['cta', 'pickPortrait'] },
  reading: { fixture: 'reading', stream: false, after: ['expand'] },
  popover: { fixture: 'primary', after: ['policy'] },
  'pure-cg': { fixture: 'primary', after: ['hideUi'] },
  waiting: { fixture: 'primary', waiting: true },
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let rafFallbacks = 0;
/** Two animation frames; falls back to a timer when the headless compositor produces no frame (virtual time). */
const raf2 = () =>
  new Promise<void>((r) => {
    let done = false;
    const fin = (viaTimer: boolean) => {
      if (done) return;
      done = true;
      if (viaTimer) rafFallbacks++;
      r();
    };
    requestAnimationFrame(() => requestAnimationFrame(() => fin(false)));
    setTimeout(() => fin(true), 120);
  });
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<E>(sel as string) as E | null;
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<E>(sel as string)] as E[];
const log: string[] = [];
const mark = (m: string) => {
  log.push(m);
  document.title = `harness: ${m}`;
};
const errors: string[] = [];
const warnings: string[] = [];

async function waitFor(sel: string, ms = 3000): Promise<HTMLElement | null> {
  const end = Date.now() + ms;
  for (;;) {
    const el = $(sel);
    if (el) return el;
    if (Date.now() > end) return null;
    await sleep(50);
  }
}

/** Rendered and laid out, ignoring opacity (entrance animations may still be at opacity 0 under virtual time). */
function displayed(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false;
  const he = el as HTMLElement;
  const ok = typeof he.checkVisibility === 'function' ? he.checkVisibility({ checkVisibilityCSS: true }) : true;
  const r = he.getBoundingClientRect();
  return ok && r.width > 0 && r.height > 0;
}

function visible(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false;
  const he = el as HTMLElement;
  const ok = typeof he.checkVisibility === 'function' ? he.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
  const r = he.getBoundingClientRect();
  return ok && r.width > 0 && r.height > 0;
}

function setPreview(p: StreamPreview | undefined) {
  useStore.setState((s) => ({ previews: { ...s.previews, [SID]: p } }));
}

function seed(sc: Scenario) {
  const media: Record<string, MediaEntry> = sc.busy ? { 'ph-cg-next': { status: 'pending', kind: 'image', label: 'scene' } } : {};
  useStore.setState((s) => ({
    conn: { ...s.conn, status: 'online', engineOnline: false },
    auth: 'ok',
    currentSessionId: SID,
    items: { [SID]: historyItems() },
    stateFiles: { [SID]: { 'game/scene.json': sceneFile(!!sc.busy) } },
    media,
    proposals: sc.busy ? { [PROPOSAL.proposal_id]: PROPOSAL } : {},
    settings: { ...s.settings, theme: P.theme as 'light' | 'dark', language: P.lang, galgameAutoHeight: P.autoHeight || !!sc.autoHeight },
    ui: { ...s.ui, launchpad: false, stageView: 'stage', composerPick: null },
  }));
}

async function streamAndSettle(sc: Scenario) {
  const startedAt = Date.now();
  if (sc.stream !== false) {
    setPreview({ turn_id: 'u1', round_id: 0, text: '', thought: '', startedAt });
    mark('typing');
    await sleep(250);
    const raw = rawStream();
    const steps = 9;
    for (let i = 1; i <= steps; i++) {
      setPreview({ turn_id: 'u1', round_id: 0, text: raw.slice(0, Math.round((raw.length * i) / steps)), thought: '', startedAt });
      mark(`delta ${i}`);
      await sleep(120);
    }
    await sleep(500);
    mark('streamed');
  }
  const item = finalItem(sc.fixture, !!sc.busy);
  actions.applySessionEvent(
    SID,
    'message.final',
    { message_id: item.message_id, turn_id: item.turn_id, segments: item.segments, ts: item.ts, sender: item.sender },
    10,
  );
  setPreview(undefined);
  mark('settled');
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  await settleFrames(reduced ? 400 : 1050);
}

function stagePick(sc: Scenario) {
  const segs = finalSegments(sc.fixture, !!sc.busy);
  const q = segs.find((s): s is Extract<Segment, { type: 'question' }> => s.type === 'question');
  if (!q) return;
  const pick: ComposerPick = {
    sessionId: SID,
    questionMessageId: q.question_message_id || 'a1',
    items: [{ value: q.choices[0], label: q.choices[0], key: '0' }],
    multi: false,
    max: 1,
    ...(q.prompt ? { prompt: q.prompt } : {}),
  };
  actions.setUi({ composerPick: pick });
}

interface V11 {
  what: string;
  before: number | null;
  after: number | null;
}
interface PagingCheck {
  pageCount: number;
  page1Ind: string;
  page1BodyH: number;
  page1DockH: number;
  page1Overflow: boolean;
  prevHintOn1: boolean;
  nextHintOn1: boolean;
  page2Ind: string | null;
  page2BodyH: number | null;
  page2DockH: number | null;
  speechInd: string | null;
  speechBodyH: number | null;
  speechDockH: number | null;
  speechFits: boolean;
  speechInkTop: number | null;
  speechBottom: number | null;
  bodyClipTop: number | null;
  bodyClipBottom: number | null;
  toChoicesOnLast: boolean;
  openedChoicesOnEnd: boolean;
  backTo1Ind: string | null;
  backTo1BodyH: number | null;
}
let v11: V11 | null = null;
let preDock: ReturnType<typeof rect> | null = null;
let pagingCheck: PagingCheck | null = null;

function clickBodyHalf(body: HTMLElement, side: 'left' | 'right') {
  const r = body.getBoundingClientRect();
  const clientX = side === 'left' ? r.left + r.width * 0.22 : r.left + r.width * 0.78;
  const clientY = r.top + r.height * 0.5;
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY }));
}

async function measurePagingCycle() {
  const stage = $('.gg-stage');
  const box = $('.gg-stage .gg-box');
  const body = $('.gg-stage .gg-box-body');
  const ind = () => txt($('.gg-stage [data-testid="gg-page-indicator"]'), 20) || null;
  const pages = $$('.gg-stage .gg-page');
  if (!stage || !box || !body || pages.length < 2) return;
  const page1Ind = ind() ?? '1/1';
  const page1BodyH = r1(body.getBoundingClientRect().height);
  const page1DockH = r1(box.getBoundingClientRect().height);
  const page1Overflow = body.scrollHeight > body.clientHeight + 2;
  const prevHintOn1 = displayed($('.gg-stage [data-testid="gg-page-hint-prev"]'));
  const nextHintOn1 = displayed($('.gg-stage [data-testid="gg-page-hint-next"]'));

  clickBodyHalf(body, 'right');
  await settleFrames(140);
  const page2Ind = ind();
  const page2BodyH = r1(body.getBoundingClientRect().height);
  const page2DockH = r1(box.getBoundingClientRect().height);

  for (let i = 0; i < pages.length && !$('.gg-page.is-active .gg-speech', body); i++) {
    clickBodyHalf(body, 'right');
    await settleFrames(120);
  }
  const sp = $('.gg-page.is-active .gg-speech', body);
  const bodyClip = clipped(body, stage);
  const spRect = sp ? rect(sp) : null;
  const spInkTop = sp ? r1(Math.min(sp.getBoundingClientRect().top, ...$$('rt', sp).map((el) => el.getBoundingClientRect().top))) : null;
  const speechInd = ind();
  const speechBodyH = r1(body.getBoundingClientRect().height);
  const speechDockH = r1(box.getBoundingClientRect().height);
  const speechFits = !!spRect && !!bodyClip && spInkTop !== null && spInkTop >= bodyClip.top - 0.5 && spRect.bottom <= bodyClip.bottom + 1;

  // Advance to the last page, verify `.is-to-choices` hint, and verify tapping forward opens choices (all viewports).
  for (let i = 0; i < pages.length && (ind() ?? '') !== `${pages.length}/${pages.length}`; i++) {
    clickBodyHalf(body, 'right');
    await settleFrames(120);
  }
  const lastNextHint = $('.gg-stage [data-testid="gg-page-hint-next"]');
  const toChoicesOnLast = !!lastNextHint && displayed(lastNextHint) && lastNextHint.classList.contains('is-to-choices');
  clickBodyHalf(body, 'right');
  await settleFrames(180);
  const openedChoicesOnEnd = box.getAttribute('data-view') === 'choices';
  if (openedChoicesOnEnd) {
    const back = $('.gg-stage .gg-face-back');
    if (back) {
      back.click();
      await settleFrames(180);
    }
  }

  for (let i = 0; i < pages.length && (ind() ?? '') !== page1Ind; i++) {
    clickBodyHalf(body, 'left');
    await settleFrames(120);
  }
  const backTo1Ind = ind();
  const backTo1BodyH = r1(body.getBoundingClientRect().height);

  pagingCheck = {
    pageCount: pages.length,
    page1Ind,
    page1BodyH,
    page1DockH,
    page1Overflow,
    prevHintOn1,
    nextHintOn1,
    page2Ind,
    page2BodyH,
    page2DockH,
    speechInd,
    speechBodyH,
    speechDockH,
    speechFits,
    speechInkTop: spInkTop,
    speechBottom: spRect?.bottom ?? null,
    bodyClipTop: bodyClip?.top ?? null,
    bodyClipBottom: bodyClip?.bottom ?? null,
    toChoicesOnLast,
    openedChoicesOnEnd,
    backTo1Ind,
    backTo1BodyH,
  };
}

/**
 * Jump finite CSS transitions/animations to their end state. Under `--virtual-time-budget` the compositor clock
 * may not advance, so with `--motion` a 220ms dock transition can still be at its start when the next step runs;
 * a real user sees it finish long before the next tap. Infinite animations (Ken Burns, breathing) are left alone.
 */
function finishAnimations() {
  const anims = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
  for (const a of anims) {
    const iters = a.effect?.getTiming().iterations;
    if (a.playState === 'finished' || iters === Infinity) continue;
    try {
      a.finish();
    } catch {
      /* infinite or detached */
    }
  }
}

async function settleFrames(ms = 450) {
  await sleep(ms);
  finishAnimations();
  await raf2();
}

async function runScenario(sc: Scenario) {
  seed(sc);
  mark('seeded');
  await settleFrames(200);
  mark('mounted');
  if (sc.waiting) {
    setPreview({ turn_id: 'u1', round_id: 0, text: '', thought: '', startedAt: Date.now() });
    await settleFrames(400);
    return;
  }
  if (sc.streamOnly) {
    setPreview({ turn_id: 'u1', round_id: 0, text: rawStream(), thought: '', startedAt: Date.now() });
    await settleFrames(500);
    mark('streaming paginated');
    return;
  }
  await streamAndSettle(sc);
  if (sc.pick) {
    stagePick(sc);
    await settleFrames();
    mark('picked');
  }
  if (P.scenario === 'rest' && !P.kb) {
    await measurePagingCycle();
    mark('paging verified');
  }
  for (const step of sc.after ?? []) {
    if (step === 'toSpeechPage') {
      const body = $('.gg-stage .gg-box-body');
      const pages = $$('.gg-stage .gg-page');
      for (let i = 0; i < pages.length && body && !$('.gg-page.is-active .gg-speech', body); i++) {
        clickBodyHalf(body, 'right');
        await settleFrames(120);
      }
      mark('flipped to speech page');
    } else if (step === 'toStickerPage') {
      const body = $('.gg-stage .gg-box-body');
      const pages = $$('.gg-stage .gg-page');
      for (let i = 0; i < pages.length && body && !$('.gg-page.is-active .gg-sticker', body); i++) {
        clickBodyHalf(body, 'right');
        await settleFrames(120);
      }
      await waitForImages(2500);
      mark('flipped to sticker page');
    } else if (step === 'cta') {
      const face = $('.gg-stage .gg-face');
      const box = $('.gg-stage .gg-box');
      const body = $('.gg-stage .gg-box-body');
      const pages = $$('.gg-stage .gg-page');
      if (displayed(face)) {
        mark('choices already displayed (wide/tall)');
      } else if (box && body) {
        for (let i = 0; i < pages.length + 1 && box.getAttribute('data-view') !== 'choices'; i++) {
          clickBodyHalf(body, 'right');
          await settleFrames(140);
        }
        mark('choices opened by last-page tap');
      } else mark('choices dock missing');
      await settleFrames();
      preDock = rect($('.gg-stage .gg-box'));
    } else if (step === 'pickRow') {
      const rows = $$('.gg-stage .gg-face .gg-choice, .gg-stage .gg-choices .gg-choice').filter(displayed);
      const uniq = [...new Set(rows)];
      v11 = { what: 'row #2 top', before: uniq[1] ? uniq[1].getBoundingClientRect().top : null, after: null };
      if (uniq[0]) {
        uniq[0].click();
        mark('row 1 clicked');
      } else mark('no visible choice row');
      await settleFrames(600);
      const again = [...new Set($$('.gg-stage .gg-face .gg-choice, .gg-stage .gg-choices .gg-choice').filter(displayed))];
      v11.after = again[1] ? again[1].getBoundingClientRect().top : null;
    } else if (step === 'pickPortrait') {
      await waitForImages(2500);
      const cards = $$('.gg-stage .gg-cpick .k-cpick-card').filter(displayed);
      v11 = { what: 'portrait #2 top', before: cards[1] ? cards[1].getBoundingClientRect().top : null, after: null };
      const hit = cards[0] ? $('.k-cpick-hit', cards[0]) : null;
      if (hit) {
        hit.click();
        mark('portrait 1 clicked');
      } else mark('no visible portrait');
      await settleFrames(600);
      const again = $$('.gg-stage .gg-cpick .k-cpick-card').filter(displayed);
      v11.after = again[1] ? again[1].getBoundingClientRect().top : null;
    } else if (step === 'expand') {
      const btn = $('.gg-stage .gg-expand-btn');
      if (btn) {
        btn.click();
        mark('expand clicked');
      } else mark('expand button missing');
      await settleFrames(500);
    } else if (step === 'hideUi') {
      const btn = $('.gg-stage .gg-ui-toggle');
      if (btn) {
        btn.click();
        mark('pure-CG toggle clicked');
      } else mark('pure-CG toggle missing');
      await settleFrames();
    } else if (step === 'policy') {
      const btn = $('.gg-stage .k-hud-policy-badge');
      if (btn) {
        btn.click();
        mark('policy clicked');
      } else mark('policy badge missing');
      await settleFrames();
    }
  }
}

async function waitForImages(ms: number) {
  const end = Date.now() + ms;
  for (;;) {
    const imgs = $$<HTMLImageElement>('img');
    const pending = imgs.filter((i) => !i.complete || i.naturalWidth === 0);
    if (!pending.length || Date.now() > end) break;
    await sleep(50);
  }
  await Promise.all($$<HTMLImageElement>('img').map((i) => (typeof i.decode === 'function' ? i.decode().catch(() => undefined) : undefined)));
}

// ───────────────────────── metrics ─────────────────────────

interface R {
  x: number;
  y: number;
  w: number;
  h: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}
const r1 = (n: number) => Math.round(n * 10) / 10;
function toR(b: { left: number; top: number; width: number; height: number }): R {
  return { x: r1(b.left), y: r1(b.top), w: r1(b.width), h: r1(b.height), top: r1(b.top), bottom: r1(b.top + b.height), left: r1(b.left), right: r1(b.left + b.width) };
}
function rect(el: Element | null | undefined): R | null {
  return el ? toR(el.getBoundingClientRect()) : null;
}
function paintedImageRect(el: HTMLImageElement): R | null {
  const box = el.getBoundingClientRect();
  const nw = el.naturalWidth;
  const nh = el.naturalHeight;
  if (!(box.width > 0 && box.height > 0 && nw > 0 && nh > 0)) return null;
  const cs = getComputedStyle(el);
  const fit = cs.objectFit || 'fill';
  const posParts = (cs.objectPosition || '50% 50%').trim().split(/\s+/);
  const parsePos = (raw: string | undefined, avail: number) => {
    if (!raw) return avail * 0.5;
    if (raw.endsWith('%')) return avail * (parseFloat(raw) / 100);
    if (raw.endsWith('px')) return parseFloat(raw);
    if (raw === 'left' || raw === 'top') return 0;
    if (raw === 'right' || raw === 'bottom') return avail;
    return avail * 0.5;
  };
  const boxRatio = box.width / box.height;
  const natRatio = nw / nh;
  let w = box.width;
  let h = box.height;
  if (fit === 'contain' || fit === 'scale-down') {
    if (natRatio > boxRatio) {
      w = box.width;
      h = box.width / natRatio;
    } else {
      h = box.height;
      w = box.height * natRatio;
    }
    if (fit === 'scale-down' && nw < w && nh < h) {
      w = nw;
      h = nh;
    }
  } else if (fit === 'cover') {
    if (natRatio > boxRatio) {
      h = box.height;
      w = box.height * natRatio;
    } else {
      w = box.width;
      h = box.width / natRatio;
    }
  } else if (fit === 'none') {
    w = nw;
    h = nh;
  }
  const ox = parsePos(posParts[0], box.width - w);
  const oy = parsePos(posParts[1] ?? posParts[0], box.height - h);
  return toR({ left: box.left + ox, top: box.top + oy, width: w, height: h });
}
function intersect(a: R, b: R): R | null {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return toR({ left, top, width: right - left, height: bottom - top });
}
/** Rect clipped by every ancestor (up to `stop`) that clips overflow on an axis. */
function clipped(el: Element, stop: Element | null): R | null {
  const b = el.getBoundingClientRect();
  let l = b.left;
  let tp = b.top;
  let rt = b.right;
  let bt = b.bottom;
  for (let p = el.parentElement; p && p !== stop?.parentElement; p = p.parentElement) {
    const cs = getComputedStyle(p);
    const pr = p.getBoundingClientRect();
    if (cs.overflowX !== 'visible') {
      l = Math.max(l, pr.left);
      rt = Math.min(rt, pr.right);
    }
    if (cs.overflowY !== 'visible') {
      tp = Math.max(tp, pr.top);
      bt = Math.min(bt, pr.bottom);
    }
    if (p === stop) break;
  }
  if (rt <= l || bt <= tp) return null;
  return toR({ left: l, top: tp, width: rt - l, height: bt - tp });
}

const canvas = document.createElement('canvas');
canvas.width = canvas.height = 1;
const c2d = canvas.getContext('2d', { willReadFrequently: true });
/** Any CSS colour → [r, g, b, a(0–255)] via a 1×1 canvas (handles `color(srgb …)` from color-mix). */
function rgba(css: string): number[] | null {
  if (!c2d || !css) return null;
  c2d.clearRect(0, 0, 1, 1);
  c2d.fillStyle = '#000';
  c2d.fillStyle = css;
  c2d.fillRect(0, 0, 1, 1);
  return [...c2d.getImageData(0, 0, 1, 1).data];
}
function colors(el: Element | null | undefined) {
  if (!el) return null;
  const cs = getComputedStyle(el);
  return { bg: rgba(cs.backgroundColor), fg: rgba(cs.color), bgCss: cs.backgroundColor, fgCss: cs.color };
}
function desc(el: Element): string {
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
  return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
}
function txt(el: Element | null | undefined, n = 60): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
}

function collect() {
  const stage = $('.gg-stage');
  const st = rect(stage);
  const top = $('.gg-top', stage ?? document);
  const hud = rect(top);
  const lane = $('.gg-bottom', stage ?? document);
  const box = $('.gg-stage .gg-box');
  const laneKids = lane ? ([...lane.children] as HTMLElement[]).filter(visible) : [];
  const dockTop = laneKids.length ? Math.min(...laneKids.map((k) => k.getBoundingClientRect().top)) : st ? st.bottom - 10 : null;
  const dockBottom = laneKids.length ? Math.max(...laneKids.map((k) => k.getBoundingClientRect().bottom)) : null;

  // HUD items: direct children plus the children of the meta strip / action group.
  const hudEls = top ? [...new Set([...$$(':scope > *', top), ...$$('.gg-top-meta > *, .gg-top-actions > *', top)])].filter(visible) : [];
  const hudItems = hudEls
    .filter((el) => !el.classList.contains('gg-top-meta') && !el.classList.contains('gg-top-actions'))
    .map((el) => ({ el: desc(el), r: rect(el), clip: clipped(el, stage) }));
  const hudContainers = hudEls.filter((el) => el.classList.contains('gg-top-meta') || el.classList.contains('gg-top-actions')).map((el) => ({ el: desc(el), r: rect(el) }));

  // Focal band offenders: any visible chrome element (outside the CG layer) intersecting the band.
  const offenders: Array<{ el: string; r: R | null }> = [];
  if (stage && st && hud && dockTop !== null) {
    const band: R = toR({ left: st.left, top: hud.bottom + 1, width: st.w, height: Math.max(0, dockTop - 1 - (hud.bottom + 1)) });
    if (band.h > 0) {
      for (const el of $$('*', stage)) {
        if (el.closest('.gg-cg-wrap, .gg-sr, .k-hud-policy-pop') || el.classList.contains('gg-bottom')) continue;
        if (!visible(el)) continue;
        const c = clipped(el, stage);
        if (c && intersect(c, band)) offenders.push({ el: desc(el), r: c });
        if (offenders.length >= 8) break;
      }
    }
  }

  // Chips: visible text width vs the width of the first 3 (location: 4) characters.
  const chips = $$('.gg-top .k-hud-chip')
    .filter(visible)
    .map((chip) => {
      const span = $('.k-hud-ellipsis', chip);
      const isMark = chip.classList.contains('k-hud-mark');
      const text = (span?.textContent ?? '').trim();
      // V1: marks show ≥ 3 characters, the location chip ≥ 4 (N2); a truncated label also needs room for the ellipsis.
      const n = isMark ? 3 : 4;
      const truncated = !!span && span.scrollWidth > span.clientWidth + 1;
      let need = 0;
      if (span && c2d) {
        c2d.font = getComputedStyle(span).font;
        need = c2d.measureText([...text].slice(0, n).join('') + (truncated && [...text].length > n ? '\u2026' : '')).width;
      }
      const numEl = $('.k-hud-num', chip);
      return {
        el: desc(chip),
        isMark,
        r: rect(chip),
        text: text.slice(0, 40),
        textW: span ? r1(span.clientWidth) : 0,
        textFull: !truncated,
        needW: r1(need),
        numClipped: numEl ? numEl.scrollWidth > numEl.clientWidth + 1 : false,
        colors: colors(chip),
      };
    });

  const body = $('.gg-stage .gg-box-body');
  const bodyClip = body && visible(body) ? clipped(body, stage) : null;
  const speeches = body ? $$('.gg-speech', body).filter(visible) : [];
  const lastSpeech = speeches.length ? speeches[speeches.length - 1] : null;
  const activePage = body ? $('.gg-page.is-active', body) : null;
  const narEl = $('.gg-stage .gg-narration');
  const lineEl = $('.gg-stage .gg-line');
  const choiceEl = $('.gg-stage .gg-choice');
  const pageNumEl = $('.gg-stage [data-testid="gg-page-indicator"]');
  const prevHintEl = $('.gg-stage [data-testid="gg-page-hint-prev"]');
  const nextHintEl = $('.gg-stage [data-testid="gg-page-hint-next"]');
  const stickerImg = $('.gg-stage .gg-page.is-active .gg-sticker img');
  const face = $('.gg-stage .gg-face');
  const faceList = $('.gg-stage .gg-face .gg-choices') ?? $('.gg-stage .gg-choices');
  const rows = [...new Set($$('.gg-stage .gg-choice'))].filter(visible);
  const recapJa = $('.gg-stage .gg-recap-ja');
  const recapZh = $('.gg-stage .gg-recap-zh');
  const policyBtn = $('.gg-stage .k-hud-policy-badge');
  const pop = $('.gg-stage .k-hud-policy-pop');
  const composer = $('.k-composer');
  const pickBar = $('.k-composer-pick');
  const cpick = $('.gg-stage .gg-cpick');
  const accent = stage ? rgba(getComputedStyle(stage).getPropertyValue('--m-galgame').trim()) : null;
  const cgImgs = $$<HTMLImageElement>('.gg-stage .gg-cg');
  const topCg = cgImgs.length ? cgImgs[cgImgs.length - 1] : null;
  const topCgCs = topCg ? getComputedStyle(topCg) : null;
  const ambientEl = $('.gg-stage .gg-cg-ambient');

  return {
    scenario: P.scenario,
    params: { vw: P.vw, vh: P.vh, mw: P.mw, st: P.st, sb: P.sb, kb: P.kb, theme: P.theme, lang: P.lang },
    inner: { w: innerWidth, h: innerHeight },
    log,
    rafFallbacks,
    errors,
    warnings: warnings.slice(0, 10),
    stage: st,
    topbar: rect($('.k-topbar')),
    hud,
    hudItems,
    hudContainers,
    hudButtons: $$('.gg-stage .gg-hud-btn')
      .filter(visible)
      .map((el) => ({ el: desc(el), r: rect(el) })),
    lane: rect(lane),
    laneKids: laneKids.map((k) => ({ el: desc(k), r: rect(k) })),
    dockTop: dockTop === null ? null : r1(dockTop),
    dockBottom: dockBottom === null ? null : r1(dockBottom),
    offenders,
    chips,
    box: box
      ? {
          r: rect(box),
          visible: visible(box),
          view: box.getAttribute('data-view'),
          cls: box.className,
          colors: colors(box),
        }
      : null,
    preDock,
    pagingCheck,
    autoHeight: !!box?.classList.contains('is-auto-height'),
    streamingPaged: !!activePage && $$('.gg-stage .gg-page').length > 1,
    pageNum: pageNumEl && visible(pageNumEl) ? { r: rect(pageNumEl), text: txt(pageNumEl, 20) } : null,
    pageHints: {
      prev: visible(prevHintEl),
      next: visible(nextHintEl),
      toChoices: !!nextHintEl && visible(nextHintEl) && nextHintEl.classList.contains('is-to-choices'),
    },
    sticker: stickerImg && visible(stickerImg) ? rect(stickerImg) : null,
    activePageIndex: activePage ? Number(activePage.getAttribute('data-page-index')) : null,
    typography: {
      narrationPx: narEl ? r1(parseFloat(getComputedStyle(narEl).fontSize) || 0) : null,
      jpPx: lineEl ? r1(parseFloat(getComputedStyle(lineEl).fontSize) || 0) : null,
      choicePx: choiceEl ? r1(parseFloat(getComputedStyle(choiceEl).fontSize) || 0) : null,
    },
    head: visible($('.gg-stage .gg-box-head')) ? rect($('.gg-stage .gg-box-head')) : null,
    body: body
      ? { r: rect(body), clip: bodyClip, visible: visible(body), scrollTop: r1(body.scrollTop), scrollHeight: body.scrollHeight, clientHeight: body.clientHeight }
      : null,
    lastSpeech: lastSpeech && visible(lastSpeech) ? rect(lastSpeech) : null,
    // Ink top of the last speech: furigana (<rt>) can sit above the speech box.
    lastSpeechInkTop:
      lastSpeech && visible(lastSpeech)
        ? r1(Math.min(lastSpeech.getBoundingClientRect().top, ...$$('rt', lastSpeech).map((el) => el.getBoundingClientRect().top)))
        : null,
    face: face ? { r: rect(face), visible: visible(face) } : null,
    list: faceList ? { r: rect(faceList), visible: visible(faceList), clip: visible(faceList) ? clipped(faceList, stage) : null } : null,
    rows: rows.map((el) => ({ r: rect(el), clip: clipped(el, stage), text: txt(el, 24), pressed: el.getAttribute('aria-pressed') })),
    recap: {
      ja: recapJa && visible(recapJa) ? { sh: recapJa.scrollHeight, ch: recapJa.clientHeight, text: txt(recapJa, 40) } : null,
      zh: recapZh && visible(recapZh) ? { sh: recapZh.scrollHeight, ch: recapZh.clientHeight, text: txt(recapZh, 40) } : null,
    },
    dockIconButtons: $$('.gg-stage .gg-mem-btn, .gg-stage .gg-expand-btn, .gg-stage .gg-face-back')
      .filter(visible)
      .map((el) => ({ el: desc(el), r: rect(el) })),
    policy: policyBtn ? { r: rect(policyBtn), visible: visible(policyBtn), colors: colors(policyBtn), label: policyBtn.getAttribute('aria-label') } : null,
    popover: pop && visible(pop) ? { r: rect(pop), colors: colors(pop) } : null,
    composer: rect(composer),
    pickBar: pickBar && displayed(pickBar) ? rect(pickBar) : null,
    cpick: cpick && displayed(cpick) ? rect(cpick) : null,
    faceHeads: $$('.gg-stage .gg-face-head')
      .filter(visible)
      .map((h) => ({ r: rect(h), kids: [...h.children].filter(visible).length })),
    pureCg: {
      hidden: !!stage?.classList.contains('is-ui-hidden'),
      toggle: visible($('.gg-stage .gg-ui-toggle')) ? { r: rect($('.gg-stage .gg-ui-toggle')), pressed: $('.gg-stage .gg-ui-toggle')!.getAttribute('aria-pressed') } : null,
      zoom: visible($('.gg-stage .gg-zoom')) ? rect($('.gg-stage .gg-zoom')) : null,
      visibleChrome: ['.gg-bottom', '.gg-box', '.gg-back', '.gg-top-meta', '.k-hud-policy'].filter((sel) => visible($(`.gg-stage ${sel}`))),
    },
    v11,
    accent,
    cg: {
      count: cgImgs.length,
      ambientVisible: visible(ambientEl),
      transitioning: $('.gg-stage [data-testid="gg-cg-viewport"]')?.getAttribute('data-cg-transitioning') ?? null,
      top: topCg
        ? {
            r: rect(topCg),
            orient: topCg.getAttribute('data-orient'),
            cls: topCg.className,
            stale: topCg.getAttribute('data-stale') === 'true',
            filter: topCgCs?.filter ?? null,
            naturalW: topCg.naturalWidth,
            naturalH: topCg.naturalHeight,
            objectFit: topCgCs?.objectFit ?? null,
            objectPosition: topCgCs?.objectPosition ?? null,
            painted: paintedImageRect(topCg),
          }
        : null,
    },
    expect: {},
  };
}

// ───────────────────────── app (inside the device frame) ─────────────────────────

function TopBarStub() {
  return (
    <header className="k-topbar" style={{ ['--mode' as string]: modeMeta('galgame').color }}>
      <button type="button" className="k-icon-btn" aria-label="menu">
        <UiIcon name="menu" size={22} />
      </button>
      <div className="k-topbar-center">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 12px', borderRadius: 999, border: '1px solid var(--line)', font: '600 14px/1.2 var(--font-sans)' }}>
          {ROLE} · {modeMeta('galgame').short}
        </span>
      </div>
      <span className="k-topbar-spacer" />
    </header>
  );
}

const ctx: CardContext = {
  sessionId: SID,
  messageId: '',
  modeId: 'galgame',
  resolveMedia: (ref) => Promise.resolve(resolveLocal(ref)),
  sendText: () => undefined,
  openPeek: () => undefined,
  openFullscreen: () => undefined,
  insertComposer: (text) => actions.setUi({ composerInsert: { text, n: Date.now() } }),
  setModePrefs: () => undefined,
  speak: () => undefined,
  copy: () => undefined,
  toast: () => undefined,
  explain: () => Promise.resolve(null),
};

function HarnessApp() {
  const items = useStore((s) => s.items[SID]);
  const preview = useStore((s) => s.previews[SID]);
  const stateFiles = useStore((s) => s.stateFiles[SID]);
  const policy = useStore((s) => (s.policies.policies.galgame ?? 'confirm_only') as MemoryPolicy);
  const [layout] = useState(() => {
    const side = P.mw - P.vw;
    const left = P.mw >= 1024 ? Math.min(280, side) : side;
    const right = side - left;
    const cols = [left > 0 ? `${left}px` : '', `${P.vw}px`, right > 0 ? `${right}px` : ''].filter(Boolean).join(' ');
    const kind = P.mw >= 1024 ? 'is-desktop' : P.mw >= 768 ? 'is-tablet' : 'is-mobile';
    return { left, right, cols, kind };
  });
  const meta = modeMeta('galgame');
  const side = { background: 'var(--card)', borderRight: '1px solid var(--line)', borderLeft: '1px solid var(--line)' };
  return (
    <div className={'k-shell ' + layout.kind + (meta.dark ? ' is-mode-dark' : '')} data-mode="galgame" style={{ gridTemplateColumns: layout.cols }}>
      {layout.left > 0 && <aside aria-hidden style={side} />}
      <section className="k-col-center">
        <TopBarStub />
        <main className="k-stage" style={{ ['--mode' as string]: meta.color }}>
          <GalgameStage
            items={items ?? []}
            preview={preview ?? null}
            stateFiles={stateFiles ?? {}}
            ctx={ctx}
            policy={policy}
            onPolicyChange={(p) => actions.setPolicyOptimistic('galgame', p)}
            onExit={() => undefined}
            personaName={ROLE}
          />
        </main>
        <Composer sessionId={SID} modeId="galgame" roleName={ROLE} />
      </section>
      {layout.right > 0 && <aside aria-hidden style={side} />}
    </div>
  );
}

function Runner() {
  useEffect(() => {
    let alive = true;
    void (async () => {
      let ok = false;
      let payload: unknown;
      try {
        const sc = SCENARIOS[P.scenario];
        if (!sc) throw new Error(`unknown scenario "${P.scenario}" (known: ${Object.keys(SCENARIOS).join(', ')})`);
        await runScenario(sc);
        mark('scenario done');
        await document.fonts.ready;
        mark('fonts');
        await waitForImages(3000);
        mark('images');
        await raf2();
        payload = collect();
        ok = true;
      } catch (e) {
        payload = { scenario: P.scenario, error: String((e as Error)?.stack ?? e), log, errors };
      }
      if (!alive) return;
      const json = JSON.stringify(payload);
      const out = document.getElementById('metrics')!;
      out.textContent = json;
      document.documentElement.dataset.ready = ok ? '1' : 'error';
      if (window.parent !== window) window.parent.postMessage({ type: 'gg-harness', ok, json }, '*');
    })();
    return () => {
      alive = false;
    };
  }, []);
  return null;
}

function runInner() {
  window.addEventListener('error', (e) => errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String((e as PromiseRejectionEvent).reason)));
  const origErr = console.error.bind(console);
  console.error = (...a: unknown[]) => {
    warnings.push(a.map(String).join(' ').slice(0, 200));
    origErr(...a);
  };
  const de = document.documentElement;
  de.dataset.theme = P.theme;
  de.style.setProperty('--safe-top', `${P.st}px`);
  de.style.setProperty('--safe-bottom', `${P.kb > 0 ? 0 : P.sb}px`);
  setUiLanguage(P.lang);
  const root = document.getElementById('root')!;
  root.style.width = `${P.mw}px`;
  root.style.height = `${frameH}px`;
  if (!P.frame) document.body.style.overflow = 'hidden';
  // The app runs under StrictMode like main.tsx; the scenario runner sits outside it so it runs exactly once.
  createRoot(root).render(
    <>
      <StrictMode>
        <HarnessApp />
      </StrictMode>
      <Runner />
    </>,
  );
}

if (P.inner || !P.frame) runInner();
else runHost();
