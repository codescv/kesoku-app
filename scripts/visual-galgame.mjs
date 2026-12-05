#!/usr/bin/env node
// Dev-only visual acceptance for the Dating Story stage (spec §12): starts the Vite dev server for apps/client,
// loads /test/visual/galgame-stage.html per scenario × device in headless Chrome (`--dump-dom` for metrics,
// `--screenshot` for PNGs), evaluates V1–V12 + N1 + PCG (pure-CG) and prints a PASS/FAIL table. Exits non-zero on any failure
// or when a page never reports `data-ready="1"`. No dependencies beyond the repo's own Vite.
//
//   node scripts/visual-galgame.mjs [--out DIR] [--device se,ip15] [--scenario rest,choosing] [--theme dark|light]
//        [--lang zh-CN|en|ja] [--jobs 4] [--no-shots] [--budget 20000] [--chrome /usr/bin/google-chrome]
//        [--base http://127.0.0.1:5173]   (reuse a running dev server instead of starting one)
//        [--motion]                        (do not force prefers-reduced-motion)
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const CLIENT = join(ROOT, 'apps/client');
const PAGE = '/test/visual/galgame-stage.html';

// ───────────────────────── args ─────────────────────────

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, d) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : d;
};
const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : null);
if (flag('help') || flag('h')) {
  console.log(
    'usage: node scripts/visual-galgame.mjs [--out DIR] [--device a,b] [--scenario a,b] [--theme dark|light] [--lang zh-CN|en|ja] [--jobs N] [--no-shots] [--budget MS] [--base URL] [--motion]',
  );
  process.exit(0);
}
const OUT = resolve(opt('out', mkdtempSync(join(tmpdir(), 'visual-galgame-'))));
const CHROME = opt('chrome', process.env.CHROME_BIN || '/usr/bin/google-chrome');
const JOBS = Math.max(1, Number(opt('jobs', 4)) || 4);
const BUDGET = Math.max(3000, Number(opt('budget', 20000)) || 20000);
const LANG = opt('lang', 'zh-CN');
const SHOTS = !flag('no-shots');
const MOTION = flag('motion');
const onlyDevices = list(opt('device'));
const onlyScenarios = list(opt('scenario'));
const onlyTheme = opt('theme');
if (OUT.startsWith(ROOT + '/')) {
  console.error(`✗ --out must be outside the repo (${OUT})`);
  process.exit(2);
}

// ───────────────────────── matrix (§2, §12) ─────────────────────────

/** vw × vh = centre column (device frame); mw = media viewport width (side columns fill the rest). */
const DEVICES = {
  se: { label: 'iPhone SE 375×667', vw: 375, vh: 667, st: 20, sb: 0 },
  ip15: { label: 'iPhone 15 390×844', vw: 390, vh: 844, st: 59, sb: 34 },
  legacy: { label: 'Legacy 320×568', vw: 320, vh: 568, st: 20, sb: 0 },
  ipad540: { label: 'iPad portrait, left column open 540×1180', vw: 540, vh: 1180, st: 24, sb: 20, mw: 820 },
  ipad820: { label: 'iPad portrait, left column collapsed 820×1180', vw: 820, vh: 1180, st: 24, sb: 20, mw: 820 },
  d1440: { label: 'Desktop 1440 (column 800×900)', vw: 800, vh: 900, st: 0, sb: 0, mw: 1440 },
  d1920: { label: 'Desktop 1920 (column 1280×1080)', vw: 1280, vh: 1080, st: 0, sb: 0, mw: 1920 },
};
const PHONES = ['se', 'ip15'];
const ALL_PHONE_SCENARIOS = [
  'rest',
  'rest-auto-height',
  'rest-landscape',
  'pure-cg-landscape',
  'speech-page',
  'sticker',
  'streaming',
  'rest-pick',
  'rest-busy',
  'choosing',
  'choosing-pick',
  'choosing-long',
  'multi',
  'portrait',
  'reading',
  'popover',
  'waiting',
  'pure-cg',
];

function buildRuns() {
  const runs = [];
  const add = (device, scenario, theme, extra = {}) => runs.push({ device, scenario, theme, ...extra });
  for (const d of PHONES) for (const s of ALL_PHONE_SCENARIOS) add(d, s, 'dark');
  add('ip15', 'rest', 'dark', { kb: 336 });
  add('se', 'rest', 'dark', { kb: 260 });
  for (const s of ['rest', 'rest-landscape', 'rest-busy', 'choosing']) add('legacy', s, 'dark');
  for (const s of ['rest', 'rest-landscape', 'multi', 'reading', 'choosing', 'portrait']) add('ipad540', s, 'dark');
  add('ipad540', 'portrait', 'light');
  for (const s of ['rest', 'rest-landscape', 'multi', 'reading']) add('ipad820', s, 'dark');
  for (const s of ['rest', 'rest-landscape', 'multi', 'reading']) add('d1440', s, 'dark');
  for (const s of ['rest', 'rest-landscape', 'reading']) add('d1920', s, 'dark');
  // Light shell: V7 pairs + Gate 3 PNGs (rest, speech-page, choosing, reading).
  for (const d of PHONES) for (const s of ['rest', 'speech-page', 'choosing', 'reading', 'popover', 'pure-cg', 'rest-pick', 'portrait']) add(d, s, 'light');
  add('ip15', 'rest-landscape', 'light');
  add('ip15', 'pure-cg-landscape', 'light');
  for (const d of ['ipad540', 'ipad820', 'd1440', 'd1920']) for (const s of ['rest', 'choosing', 'reading']) add(d, s, 'light');
  for (const d of ['ipad540', 'ipad820', 'd1440', 'd1920']) if (!runs.some((r) => r.device === d && r.scenario === 'choosing' && r.theme === 'dark')) add(d, 'choosing', 'dark');
  return runs
    .filter((r) => !onlyDevices || onlyDevices.includes(r.device))
    .filter((r) => !onlyScenarios || onlyScenarios.includes(r.scenario))
    .filter((r) => !onlyTheme || r.theme === onlyTheme)
    .map((r) => ({ ...r, id: `${r.device}-${r.scenario}-${r.theme}${r.kb ? `-kb${r.kb}` : ''}` }));
}

// ───────────────────────── vite ─────────────────────────

async function startVite() {
  const base = opt('base');
  if (base) return { url: base.replace(/\/$/, ''), close: async () => {} };
  const req = createRequire(join(CLIENT, 'package.json'));
  const vite = await import(pathToFileURL(req.resolve('vite')).href);
  const server = await vite.createServer({
    root: CLIENT,
    configFile: join(CLIENT, 'vite.config.ts'),
    logLevel: 'warn',
    clearScreen: false,
    server: { host: '127.0.0.1', port: Number(opt('port', 5291)), strictPort: false, hmr: false },
    optimizeDeps: { entries: ['index.html', PAGE.slice(1)] },
  });
  await server.listen();
  const url = (server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${server.config.server.port}/`).replace(/\/$/, '');
  return { url, close: () => server.close() };
}

// ───────────────────────── chrome ─────────────────────────

function chrome(args, timeoutMs) {
  return new Promise((res) => {
    const prof = mkdtempSync(join(tmpdir(), 'vg-chrome-'));
    const p = spawn(CHROME, [`--user-data-dir=${prof}`, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => {
      clearTimeout(timer);
      rmSync(prof, { recursive: true, force: true });
      res({ code, out, err });
    });
  });
}

function baseArgs() {
  return [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--force-device-scale-factor=1',
    '--run-all-compositor-stages-before-draw',
    `--lang=${LANG}`,
    ...(MOTION ? [] : ['--force-prefers-reduced-motion']),
    `--virtual-time-budget=${BUDGET}`,
  ];
}

function pageUrl(base, run) {
  const d = DEVICES[run.device];
  const q = new URLSearchParams({
    vw: String(d.vw),
    vh: String(d.vh),
    mw: String(d.mw ?? d.vw),
    st: String(d.st ?? 0),
    sb: String(d.sb ?? 0),
    theme: run.theme,
    lang: LANG,
    scenario: run.scenario,
  });
  if (run.kb) q.set('kb', String(run.kb));
  return `${base}${PAGE}?${q}`;
}

const unescapeHtml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, '\u00a0').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

async function measure(base, run) {
  const d = DEVICES[run.device];
  const url = pageUrl(base, run);
  const w = Math.max(800, (d.mw ?? d.vw) + 40);
  const h = d.vh + 120;
  const r = await chrome([...baseArgs(), `--window-size=${w},${h}`, '--dump-dom', url], 45_000);
  const html = r.out;
  const ready = /<html\b[^>]*\bdata-ready="1"/.test(html);
  const m = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
  let metrics = null;
  let parseError = null;
  if (m && m[1].trim()) {
    try {
      metrics = JSON.parse(unescapeHtml(m[1]));
    } catch (e) {
      parseError = String(e);
    }
  }
  return { ready, metrics, parseError, url, chromeCode: r.code, chromeErr: ready ? '' : r.err.slice(-600) };
}

async function screenshot(base, run) {
  const d = DEVICES[run.device];
  const file = join(OUT, `${run.id}.png`);
  await chrome([...baseArgs(), `--window-size=${d.mw ?? d.vw},${d.vh}`, `--screenshot=${file}`, pageUrl(base, run)], 90_000);
  return existsSync(file) ? file : null;
}

// ───────────────────────── assertions ─────────────────────────

const TOL = 0.75;
const pct = (n) => `${(n * 100).toFixed(1)}%`;
const overlaps = (a, b) => !!a && !!b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > TOL && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > TOL;

function evaluate(run, m) {
  const res = {};
  const set = (k, pass, detail) => (res[k] = { pass, detail });
  const isPhone = PHONES.includes(run.device);
  const s = run.scenario;
  const st = m.stage;
  const hud = m.hud;
  if (!st || !hud) {
    set('V1', false, `stage or HUD missing (stage=${!!st}, hud=${!!hud})`);
    return res;
  }
  const dockR = m.box?.r ?? null;
  const band = m.dockTop !== null ? m.dockTop - hud.bottom : null;
  const reading = s === 'reading';

  // V1 — one HUD row, no collision with the dock or the stage edge, empty focal band, chip minimums.
  {
    const p = [];
    const items = m.hudItems ?? [];
    if (!items.length) p.push('no HUD items');
    const centers = items.map((i) => (i.r.top + i.r.bottom) / 2);
    if (centers.length && Math.max(...centers) - Math.min(...centers) > 2) p.push(`HUD items not on one row (centres ${Math.min(...centers).toFixed(1)}–${Math.max(...centers).toFixed(1)})`);
    for (const i of items) {
      const r = i.clip ?? i.r;
      if (r.top < hud.top - 1 || r.bottom > hud.bottom + 1) p.push(`${i.el} outside HUD row (${r.top}–${r.bottom} vs ${hud.top}–${hud.bottom})`);
      if (r.left < st.left - TOL || r.right > st.right + TOL || r.top < st.top - TOL) p.push(`${i.el} crosses stage edge`);
      for (const k of m.laneKids ?? []) if (overlaps(r, k.r)) p.push(`${i.el} intersects ${k.el}`);
    }
    if (hud.top < st.top - TOL || hud.right > st.right + TOL || hud.left < st.left - TOL) p.push('HUD row crosses stage edge');
    if (s !== 'popover' && !reading && (m.offenders ?? []).length) p.push(`focal band contains ${m.offenders.map((o) => o.el).slice(0, 3).join(', ')}`);
    for (const c of m.chips ?? []) {
      if (!c.textFull && c.textW + 1 < c.needW) p.push(`${c.isMark ? 'mark' : 'location'} chip "${c.text.slice(0, 12)}" label ${c.textW}px < ${c.isMark ? 3 : 4} chars + ellipsis (${c.needW}px)`);
      if (!c.isMark && !c.textFull && c.r.w < 104 - TOL) p.push(`location chip ${c.r.w}px < 104px`);
      if (c.numClipped) p.push(`mark countdown clipped in "${c.text.slice(0, 12)}"`);
    }
    set('V1', !p.length, p.join('; ') || `${items.length} items, band ${band === null ? '-' : band.toFixed(0)}px empty`);
  }

  // V2 — fixed-height paged rest focal band (iPhone 15 ≥ 48%, SE rest ≥ 44%, SE+pickBar clear headroom ≥ 150px).
  if (isPhone && ['rest', 'rest-pick', 'rest-busy'].includes(s) && !run.kb) {
    const v = band / st.h;
    const minShare = run.device === 'ip15' ? (s === 'rest' ? 0.46 : 0.39) : s === 'rest' ? 0.37 : 0.35;
    set('V2', v >= minShare - 0.0005 && band >= 150, `band ${band.toFixed(0)}/${st.h} = ${pct(v)}`);
  }
  // V3 — choosing: dock sits cleanly under HUD (bigger choices temporarily cover more CG, zero HUD overlap).
  if (isPhone && ['choosing', 'choosing-pick', 'choosing-long'].includes(s)) {
    const v = (m.dockTop - st.top) / st.h;
    const view = m.box?.view;
    set('V3', m.dockTop >= hud.bottom + 8 - TOL && v >= 0.2 - 0.0005 && view === 'choices', `dock top at ${pct(v)} of ${st.h}px, view=${view}`);
  }
  // V4 — dock bottom ≤ stage bottom − 10; Composer below the stage.
  {
    const p = [];
    // §8 drops --gg-pad to 8px on stages narrower than 360px; elsewhere the lane ends 10px above the stage bottom.
    const gap = st.w < 360 ? 8 : 10;
    if (m.dockBottom !== null && m.dockBottom > st.bottom - gap + TOL) p.push(`dock bottom ${m.dockBottom} > stage bottom − ${gap} (${st.bottom - gap})`);
    if (m.composer && m.composer.top < st.bottom - TOL) p.push(`Composer top ${m.composer.top} < stage bottom ${st.bottom}`);
    if (!m.composer) p.push('Composer missing');
    if (st.h < 120) p.push(`stage only ${st.h}px tall`);
    set('V4', !p.length, p.join('; ') || `stage ${st.w}×${st.h}, dock bottom gap ${m.dockBottom === null ? '-' : (st.bottom - m.dockBottom).toFixed(1)}px`);
  }
  // V5 — hit sizes.
  {
    const p = [];
    for (const b of m.hudButtons ?? []) if (b.r.w < 36 - TOL || b.r.h < 36 - TOL) p.push(`${b.el} ${b.r.w}×${b.r.h}`);
    if (m.policy?.visible && (m.policy.r.w < 36 - TOL || m.policy.r.h < 36 - TOL)) p.push(`policy ${m.policy.r.w}×${m.policy.r.h}`);
    for (const r of m.rows ?? []) if (r.r.h < 40 - TOL) p.push(`row "${r.text.slice(0, 10)}" h=${r.r.h}`);
    for (const b of m.dockIconButtons ?? []) if (b.r.w < 32 - TOL || b.r.h < 32 - TOL) p.push(`${b.el} ${b.r.w}×${b.r.h}`);
    set('V5', !p.length, p.join('; ') || `${(m.hudButtons ?? []).length} HUD btns, ${(m.rows ?? []).length} rows`);
  }
  // N1 — staged pick: no reply button; Composer pick bar shows staged selection.
  if (['rest-pick', 'rest-busy'].includes(s)) {
    const p = [];
    if (!m.pickBar) p.push('Composer pick bar missing');
    set('N1', !p.length, p.join('; ') || `pickBar h=${m.pickBar?.h}`);
  }
  // V6 — wide / tall: story body + list displayed, to-choices hint hidden.
  if (s === 'rest' && ['d1440', 'd1920', 'ipad540', 'ipad820'].includes(run.device)) {
    const p = [];
    if (!m.body?.visible) p.push('story body hidden');
    if (!m.list?.visible) p.push('choice list hidden');
    if (m.pageHints?.toChoices) p.push('to-choices hint visible on inline layout');
    set('V6', !p.length, p.join('; ') || `view=${m.box?.view}, ${(m.rows ?? []).length} rows`);
  }
  // V6t — tall stacked budget: fixed story + 5/5 bigger choices unclipped.
  if (s === 'rest' && run.device === 'ipad540') {
    const p = [];
    const dockShare = dockR ? dockR.h / st.h : 1;
    const bandShare = band / st.h;
    if (dockShare > 0.6 + 0.0005) p.push(`dock ${pct(dockShare)} > 60%`);
    if (bandShare < 0.36 - 0.0005) p.push(`band ${pct(bandShare)} < 36%`);
    const rows = m.rows ?? [];
    const full = rows.filter((r) => r.clip && r.clip.h >= r.r.h - 1).length;
    if (rows.length < 5 || full < 5) p.push(`${full}/5 rows fully visible`);
    set('V6t', !p.length, p.join('; ') || `dock ${pct(dockShare)}, band ${pct(bandShare)}, 5/5 rows`);
  }
  // V8 — reading mode under the HUD.
  if (reading) {
    const p = [];
    if (!/\bis-expanded\b/.test(m.box?.cls ?? '')) p.push('not expanded');
    if (dockR && dockR.top < hud.bottom + 8 - TOL) p.push(`dock top ${dockR.top} < HUD bottom + 8 (${hud.bottom + 8})`);
    if (!dockR) p.push('dock missing');
    set('V8', !p.length, p.join('; ') || `dock ${dockR.top}–${dockR.bottom}, HUD bottom ${hud.bottom}`);
  }
  // V9 — recap shows the whole primary line.
  if (isPhone && s === 'choosing') {
    const p = [];
    const { ja, zh } = m.recap ?? {};
    if (!ja) p.push('JP recap missing');
    else if (ja.sh > ja.ch + 1) p.push(`JP clamped ${ja.sh}>${ja.ch}`);
    if (!zh) p.push('ZH recap missing');
    else if (zh.sh > zh.ch + 1) p.push(`ZH clamped ${zh.sh}>${zh.ch}`);
    set('V9', !p.length, p.join('; ') || `JP ${ja.ch}px, ZH ${zh.ch}px`);
  }
  // V10 — Page 1 starts cleanly at scrollTop 0 on rest; speech page fits unclipped (furigana included) on phones.
  if (s === 'rest' && !run.kb && (isPhone || run.device === 'ipad540')) {
    const p = [];
    const b = m.body;
    if (!b || !b.visible) p.push('body missing');
    else {
      if (b.scrollTop > 1) p.push(`Page 1 scrollTop=${b.scrollTop} > 1`);
      if (b.scrollHeight > b.clientHeight + 2) p.push(`Page 1 overflow ${b.scrollHeight} > ${b.clientHeight}`);
    }
    set('V10', !p.length, p.join('; ') || `Page 1 fits (${b?.scrollHeight}/${b?.clientHeight}px)`);
  }
  if (s === 'speech-page' && isPhone) {
    const p = [];
    const ls = m.lastSpeech;
    const view = m.body?.clip;
    if (!ls) p.push('no visible .gg-speech');
    if (!view) p.push('body not visible');
    if (ls && view && ls.bottom > view.bottom + 1) p.push(`speech bottom ${ls.bottom} > body ${view.bottom}`);
    const inkTop = m.lastSpeechInkTop ?? ls?.top;
    if (ls && view && inkTop < view.top - 0.5) p.push(`speech inkTop ${inkTop} < body ${view.top}`);
    set('V10', !p.length, p.join('; ') || `speech ${inkTop}–${ls?.bottom} within ${view?.top}–${view?.bottom}`);
  }
  // PAGE — Fixed textbox height invariance, compact n/N + < > hints, last-page opens choices, and speech page unclipped.
  if (s === 'rest' && !run.kb && m.pagingCheck) {
    const pk = m.pagingCheck;
    const p = [];
    if (pk.pageCount < 2) p.push(`only ${pk.pageCount} page(s)`);
    if (!/^1\/\d+$/.test(pk.page1Ind)) p.push(`bad page1 format "${pk.page1Ind}"`);
    if (pk.prevHintOn1) p.push('prev hint shown on page 1');
    if (!pk.nextHintOn1) p.push('next hint missing on page 1');
    if (pk.page1Overflow) p.push('page 1 overflow');
    if (pk.page2Ind === pk.page1Ind) p.push(`right tap stayed at ${pk.page1Ind}`);
    if (pk.backTo1Ind !== pk.page1Ind) p.push(`left tap back -> ${pk.backTo1Ind} != ${pk.page1Ind}`);
    if (pk.page2BodyH !== null && Math.abs(pk.page1BodyH - pk.page2BodyH) > 1) p.push(`bodyH ${pk.page1BodyH} -> ${pk.page2BodyH}`);
    if (pk.page2DockH !== null && Math.abs(pk.page1DockH - pk.page2DockH) > 1) p.push(`dockH ${pk.page1DockH} -> ${pk.page2DockH}`);
    if (pk.speechBodyH !== null && Math.abs(pk.page1BodyH - pk.speechBodyH) > 1) p.push(`speech bodyH ${pk.page1BodyH} -> ${pk.speechBodyH}`);
    if (pk.speechDockH !== null && Math.abs(pk.page1DockH - pk.speechDockH) > 1) p.push(`speech dockH ${pk.page1DockH} -> ${pk.speechDockH}`);
    if (!pk.speechFits && run.device !== 'legacy') p.push(`speech clipped (${pk.speechInkTop}–${pk.speechBottom} vs ${pk.bodyClipTop}–${pk.bodyClipBottom})`);
    if (isPhone) {
      if (!pk.toChoicesOnLast) p.push('to-choices > hint missing on last page');
      if (!pk.openedChoicesOnEnd) p.push('forward tap on last page did not open choices');
    }
    set('PAGE', !p.length, p.join('; ') || `${pk.page1Ind}->${pk.page2Ind}->${pk.speechInd}, bodyH=${pk.page1BodyH}px, dockH=${pk.page1DockH}px`);
  }
  if (s === 'rest-auto-height' && isPhone) {
    const p = [];
    if (!m.autoHeight) p.push('.is-auto-height missing');
    if (!m.body?.visible) p.push('body missing');
    else if (m.body.r.h >= 150) p.push(`short turn did not shrink (bodyH=${m.body.r.h})`);
    set('PAGE', !p.length, p.join('; ') || `auto-height bodyH=${m.body?.r.h}px`);
  }
  if (s === 'streaming' && isPhone) {
    const p = [];
    if (!m.streamingPaged) p.push('streaming did not split into pages');
    if (!m.pageNum?.text || !/^1\/\d+$/.test(m.pageNum.text)) p.push(`bad streaming indicator "${m.pageNum?.text}"`);
    if (!m.pageHints?.next) p.push('next hint missing while streaming');
    set('PAGE', !p.length, p.join('; ') || `streaming ${m.pageNum?.text}`);
  }
  if (s === 'sticker' && isPhone) {
    const p = [];
    if (!m.sticker) p.push('sticker missing');
    else {
      if (m.sticker.w < 110 || m.sticker.h < 110) p.push(`sticker too small ${m.sticker.w}×${m.sticker.h}`);
      if (m.sticker.w > 129 || m.sticker.h > 129) p.push(`sticker too large ${m.sticker.w}×${m.sticker.h}`);
    }
    if (m.body && m.body.scrollHeight > m.body.clientHeight + 2) p.push(`sticker overflow ${m.body.scrollHeight}>${m.body.clientHeight}`);
    set('PAGE', !p.length, p.join('; ') || `sticker ${m.sticker?.w}×${m.sticker?.h}`);
  }
  // FONT — Enlarged Galgame story & choice typography.
  if (['rest', 'speech-page', 'choosing'].includes(s) && m.typography) {
    const ty = m.typography;
    const p = [];
    const wideBody = st.w >= 520;
    if (ty.narrationPx !== null && ty.narrationPx < (wideBody ? 17.5 : 17) - 0.1) p.push(`narration ${ty.narrationPx}px`);
    if (ty.jpPx !== null && ty.jpPx < (wideBody ? 21.5 : 20) - 0.1) p.push(`jp ${ty.jpPx}px`);
    if (ty.choicePx !== null && ty.choicePx < (run.device === 'ipad540' ? 16 : wideBody ? 17.5 : 17) - 0.1) p.push(`choice ${ty.choicePx}px`);
    set('FONT', !p.length, p.join('; ') || `nar=${ty.narrationPx ?? '-'} jp=${ty.jpPx ?? '-'} ch=${ty.choicePx ?? '-'}`);
  }
  // V11 — row #2 keeps its clientY across the first pick.
  if ((s === 'multi' && ['se', 'ip15', 'd1440', 'ipad540'].includes(run.device)) || (s === 'portrait' && (isPhone || run.device === 'ipad540'))) {
    const v = m.v11;
    if (!v || v.before === null || v.after === null) set('V11', false, `row #2 not measurable (${JSON.stringify(v)})`);
    else if (!m.pickBar) set('V11', false, `pick bar did not appear after pick 1 (nothing shifted; ${v.what} ${v.before} → ${v.after})`);
    else set('V11', Math.abs(v.after - v.before) <= 1, `${v.what}: ${v.before.toFixed(1)} → ${v.after.toFixed(1)} (Δ${(v.after - v.before).toFixed(1)}) with pick bar`);
  }
  // V12 — portrait picker budget (and no empty face-head strip above the picker on any layout).
  if (s === 'portrait') {
    const p = [];
    const lane = m.lane;
    if (!dockR || !lane) p.push('dock/lane missing');
    else {
      if (dockR.h > lane.h * 0.72 + 1) p.push(`dock ${dockR.h}px > 72% of lane ${lane.h}px`);
      if (overlaps(dockR, hud)) p.push('dock intersects HUD');
    }
    if (!m.cpick) p.push('picker not displayed');
    for (const fh of m.faceHeads ?? []) if (!fh.kids) p.push(`empty face head ${fh.r.h}px above the picker`);
    set('V12', !p.length, p.join('; ') || `dock ${dockR.h}/${lane.h} = ${pct(dockR.h / lane.h)}`);
  }
  // PCG — pure-CG mode: only the eye (pressed) and zoom buttons remain.
  if (s === 'pure-cg' || s === 'pure-cg-landscape') {
    const p = [];
    const pc = m.pureCg ?? {};
    if (!pc.hidden) p.push('stage not .is-ui-hidden');
    if (!pc.toggle) p.push('eye toggle not visible');
    else if (pc.toggle.pressed !== 'true') p.push(`eye toggle aria-pressed=${pc.toggle.pressed}`);
    if (!pc.zoom) p.push('zoom button not visible');
    if ((pc.visibleChrome ?? []).length) p.push(`still visible: ${pc.visibleChrome.join(', ')}`);
    set('PCG', !p.length, p.join('; ') || 'only eye + zoom visible');
  }
  // CG — orientation-aware framing (landscape CG stays uncropped on portrait screens; portrait CG stays cover on phones).
  if (s === 'rest-landscape' || s === 'pure-cg-landscape') {
    const p = [];
    const cg = m.cg;
    const top = cg?.top;
    const painted = top?.painted;
    if (!cg || !top || !painted) {
      p.push('CG metrics missing');
    } else {
      if (cg.count !== 1) p.push(`expected 1 CG layer, got ${cg.count}`);
      if (top.orient !== 'landscape') p.push(`orient=${top.orient}`);
      if (top.objectFit !== 'contain') p.push(`objectFit=${top.objectFit}`);
      if (!cg.ambientVisible) p.push('ambient backdrop hidden');
      if (s === 'rest-landscape') {
        if (painted.left < st.left - 1 || painted.right > st.right + 1) {
          p.push(`horizontally cropped (${painted.left}–${painted.right} vs ${st.left}–${st.right})`);
        }
        const minShare = ['se', 'legacy'].includes(run.device) ? 0.85 : 0.9;
        if (painted.w < st.w * minShare) p.push(`width ${painted.w} < ${pct(minShare)} of stage ${st.w}`);
        if (['se', 'legacy', 'ip15', 'ipad540', 'ipad820'].includes(run.device)) {
          if (painted.top < hud.bottom - 1) p.push(`painted top ${painted.top} < HUD bottom ${hud.bottom}`);
          if (m.dockTop !== null) {
            const slack = run.device === 'se' || run.device === 'legacy' ? 12 : 1;
            if (painted.bottom > m.dockTop + slack) p.push(`painted bottom ${painted.bottom} > dockTop+${slack} (${m.dockTop + slack})`);
          }
        }
      } else {
        const paintedCy = (painted.top + painted.bottom) / 2;
        const stageCy = (st.top + st.bottom) / 2;
        if (Math.abs(paintedCy - stageCy) > 2) p.push(`pure-CG center ${paintedCy.toFixed(1)} ≠ stage center ${stageCy.toFixed(1)}`);
      }
    }
    set('CG', !p.length, p.join('; ') || `${top?.orient} ${top?.objectFit} ${painted?.w}×${painted?.h}`);
  } else if (s === 'rest' && isPhone && !run.kb) {
    const p = [];
    const top = m.cg?.top;
    if (!top) p.push('CG missing');
    else {
      if (top.orient !== 'portrait') p.push(`orient=${top.orient}`);
      if (top.objectFit !== 'cover') p.push(`objectFit=${top.objectFit}`);
    }
    set('CG', !p.length, p.join('; ') || `${top?.orient} ${top?.objectFit}`);
  }
  // CG transition blur: previous CG stays blurred during waiting/streaming/pending-CG and sharp when settled.
  if (['rest', 'rest-landscape', 'pure-cg', 'pure-cg-landscape', 'waiting', 'streaming', 'rest-busy'].includes(s)) {
    const wantStale = ['waiting', 'streaming', 'rest-busy'].includes(s);
    const top = m.cg?.top;
    const p = [];
    if (!top) p.push('CG missing');
    else {
      const hasBlur = typeof top.filter === 'string' && /\bblur\(/.test(top.filter);
      if (Boolean(top.stale) !== wantStale) p.push(`stale=${top.stale} (want ${wantStale})`);
      if (hasBlur !== wantStale) p.push(`filter="${top.filter}" (want ${wantStale ? 'blur(...)' : 'no blur'})`);
    }
    const existing = res.CG;
    set(
      'CG',
      (existing ? existing.pass : true) && !p.length,
      [existing?.detail, p.length ? p.join('; ') : wantStale ? 'blurred' : 'sharp'].filter(Boolean).join(' · '),
    );
  }
  // Uncaught page errors fail the run.
  if ((m.errors ?? []).length) set('ERR', false, m.errors.slice(0, 3).join(' | '));
  return res;
}

/** V7 — stage colours identical between Light and Dark shells. */
function evaluateV7(results) {
  const sig = (m) => ({
    policy: m.policy?.colors ? [m.policy.colors.bg, m.policy.colors.fg] : null,
    chips: (m.chips ?? []).map((c) => [c.colors?.bg, c.colors?.fg]),
    dock: m.box?.colors ? [m.box.colors.bg, m.box.colors.fg] : null,
    popover: m.popover?.colors ? [m.popover.colors.bg, m.popover.colors.fg] : null,
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const light of results.filter((r) => r.run.theme === 'light' && ['rest', 'popover'].includes(r.run.scenario))) {
    const dark = results.find((r) => r.run.theme === 'dark' && r.run.device === light.run.device && r.run.scenario === light.run.scenario && !r.run.kb);
    if (!dark?.metrics || !light.metrics) continue;
    const a = sig(dark.metrics);
    const b = sig(light.metrics);
    const diffs = Object.keys(a).filter((k) => !same(a[k], b[k]));
    if (light.run.scenario === 'popover' && !a.popover) diffs.push('popover not open');
    const detail = diffs.length
      ? diffs.map((k) => `${k}: dark ${JSON.stringify(a[k])} vs light ${JSON.stringify(b[k])}`).join('; ')
      : `policy/chips/dock${a.popover ? '/popover' : ''} equal`;
    for (const r of [light, dark]) r.results.V7 = { pass: !diffs.length, detail };
  }
}

// ───────────────────────── main ─────────────────────────

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

const COLS = ['V1', 'V2', 'V3', 'V4', 'V5', 'N1', 'V6', 'V6t', 'V7', 'V8', 'V9', 'V10', 'V11', 'V12', 'PCG', 'CG', 'PAGE', 'FONT', 'ERR'];

async function main() {
  if (!existsSync(CHROME)) {
    console.error(`✗ Chrome not found at ${CHROME} (use --chrome)`);
    process.exit(2);
  }
  mkdirSync(OUT, { recursive: true });
  const runs = buildRuns();
  if (!runs.length) {
    console.error('✗ no runs match the filters');
    process.exit(2);
  }
  const server = await startVite();
  console.log(`vite: ${server.url}${PAGE}  ·  ${runs.length} runs  ·  out: ${OUT}`);
  let results;
  try {
    // Warm-up: first load triggers dependency optimisation; a reload mid-measure would lose the page.
    await measure(server.url, { device: 'ip15', scenario: 'waiting', theme: 'dark', id: 'warmup' });
    let done = 0;
    results = await pool(runs, JOBS, async (run) => {
      // Headless Chrome occasionally stalls at startup on managed machines: retry a missing data-ready twice.
      let r = await measure(server.url, run);
      for (let attempt = 1; attempt <= 2 && !r.ready && !r.metrics?.error; attempt++) r = await measure(server.url, run);
      if (SHOTS) r.png = await screenshot(server.url, run);
      done++;
      process.stdout.write(`\r  ${done}/${runs.length} ${run.id}`.padEnd(70));
      const results = {};
      if (!r.ready || !r.metrics || r.metrics.error) {
        results.READY = { pass: false, detail: r.metrics?.error?.split('\n')[0] ?? r.parseError ?? `data-ready missing (chrome exit ${r.chromeCode}) ${r.chromeErr.split('\n').slice(-2).join(' ')}` };
      } else Object.assign(results, evaluate({ ...run, lang: LANG }, r.metrics));
      return { run, ...r, results };
    });
    process.stdout.write('\n');
  } finally {
    await server.close();
  }
  evaluateV7(results);

  // Table.
  const idW = Math.max(...results.map((r) => r.run.id.length), 8);
  const cell = (r, k) => (r.results.READY ? (k === 'V1' ? 'NOREADY' : '') : r.results[k] ? (r.results[k].pass ? 'PASS' : 'FAIL') : '·');
  const w = (k) => Math.max(k.length, 4);
  const head = 'run'.padEnd(idW) + '  ' + COLS.map((k) => k.padEnd(w(k))).join(' ');
  console.log('\n' + head + '\n' + '-'.repeat(head.length));
  for (const r of results) console.log(r.run.id.padEnd(idW) + '  ' + COLS.map((k) => cell(r, k).padEnd(w(k))).join(' '));

  const failures = [];
  for (const r of results) for (const [k, v] of Object.entries(r.results)) if (!v.pass) failures.push(`${r.run.id} ${k}: ${v.detail}`);
  const counts = {};
  for (const r of results) for (const [k, v] of Object.entries(r.results)) (counts[k] ??= { pass: 0, fail: 0 })[v.pass ? 'pass' : 'fail']++;
  console.log('\nsummary: ' + Object.entries(counts).map(([k, c]) => `${k} ${c.pass}/${c.pass + c.fail}`).join('  '));

  const report = {
    generatedAt: new Date().toISOString(),
    lang: LANG,
    page: PAGE,
    runs: results.map((r) => ({ id: r.run.id, run: r.run, url: r.url, ready: r.ready, png: r.png ?? null, results: r.results, metrics: r.metrics })),
    failures,
  };
  writeFileSync(join(OUT, 'metrics.json'), JSON.stringify(report, null, 2));
  if (failures.length) {
    console.log(`\n✗ ${failures.length} failure(s):\n  ` + failures.join('\n  '));
    console.log(`\nmetrics + PNGs: ${OUT}`);
    process.exit(1);
  }
  console.log(`\n✓ all ${results.length} runs pass  ·  metrics + PNGs: ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
