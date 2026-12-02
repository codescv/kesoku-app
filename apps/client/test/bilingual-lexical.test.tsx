import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { LexToken, Segment } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import {
  BilingualCard,
  LexCard,
  alignSpansToRuby,
  cacheSentenceLex,
  cachedWord,
  clearLexCacheForTest,
  clearLexicalCache,
  explainLexCached,
  findToken,
  getCachedSentenceLex,
  normalizeSentenceKey,
  toWordUnits,
  tokenSpans,
} from '../src/features/segments/BilingualCard';
import {
  LEXICAL_TEXT_MAX_CHARS,
  LEXICAL_TOKEN_MAX_CHARS,
  PREFETCH_BUSY_RETRY_MS,
  PREFETCH_DEBOUNCE_MS,
  SENTENCE_LEX_MAX,
  explainLexical,
  extractPrefetchableJpLines,
  isPrefetchedSentence,
  markPrefetchedSentence,
  prefetchLexicalLines,
} from '../src/lib/lexical';
import { RpcError } from '../src/lib/ws';
import { kesoku } from '../src/lib/client';
import { useStore } from '../src/lib/store';
import type { ChatItem } from '../src/lib/types';
import { MessageList } from '../src/features/session/MessageList';
import { GalgameStage } from '../src/features/modes/galgame/GalgameStage';
import { Translation } from '../src/features/cards/kinds/Translation';
import { LessonCard } from '../src/features/cards/kinds/LessonCard';
import { makeCtx } from './cards/ctx';

beforeEach(() => {
  clearLexCacheForTest();
  setUiLanguage('zh-CN');
  useStore.setState({ items: {}, previews: {}, toasts: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearLexCacheForTest();
  setUiLanguage('system');
  cleanup();
});

describe('BilingualCard whole-sentence lexical analysis', () => {
  const plain = '天気はいいね';
  const seg = { type: 'bilingual' as const, ja_plain: plain, zh: '天气真好呢' };
  const SENTENCE: LexToken[] = [
    { surface: '天気', reading: 'てんき', gloss_zh: '天气-整句' },
    { surface: 'は', gloss_zh: '提示助词-整句' },
    { surface: 'いい', gloss_zh: '好-整句' },
    { surface: 'ね', gloss_zh: '语气-整句' },
  ];

  it('caches every sense-group and serves other words with zero extra requests and no spinner', async () => {
    const explain = vi.fn(async (text: string, tok: string) => {
      cacheSentenceLex(text, SENTENCE);
      return SENTENCE.find((t) => t.surface === tok) ?? { surface: tok };
    });
    const onWord = vi.fn();
    const { container } = render(<BilingualCard seg={seg} resolveVoice={vi.fn()} explain={explain} onWord={onWord} />);
    const words = () => Array.from(container.querySelectorAll('.k-word')) as HTMLElement[];
    await act(async () => fireEvent.click(words()[0]));
    expect(explain).toHaveBeenCalledTimes(1);
    expect(screen.getByText('天气-整句')).toBeTruthy();
    expect(getCachedSentenceLex(plain)).toHaveLength(4);

    // Units are now upgraded along the sentence analysis: 天気 / は / いい / ね.
    expect(words().map((w) => w.textContent)).toEqual(['天気', 'は', 'いい', 'ね']);
    const iiBtn = words().find((w) => w.textContent === 'いい')!;
    act(() => {
      fireEvent.click(iiBtn); // synchronous: no awaiting needed
    });
    expect(explain).toHaveBeenCalledTimes(1);
    expect(screen.getByText('好-整句')).toBeTruthy();
    expect(container.querySelector('.k-lex-loading')).toBeNull();
    expect(onWord).toHaveBeenLastCalledWith(SENTENCE[2], plain);
  });

  it('a fresh card for an already-analysed sentence needs no request at all', () => {
    cacheSentenceLex(plain, SENTENCE);
    const explain = vi.fn();
    const { container } = render(<BilingualCard seg={seg} resolveVoice={vi.fn()} explain={explain} />);
    const ne = (Array.from(container.querySelectorAll('.k-word')) as HTMLElement[]).find((w) => w.textContent === 'ね')!;
    act(() => {
      fireEvent.click(ne);
    });
    expect(explain).not.toHaveBeenCalled();
    expect(screen.getByText('语气-整句')).toBeTruthy();
  });

  it('taps on other words while the sentence is loading share the single request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetcher = vi.fn(async (text: string, tok: string) => {
      await gate;
      cacheSentenceLex(text, SENTENCE);
      return SENTENCE.find((t) => t.surface === tok) ?? null;
    });
    const a = explainLexCached(plain, '天気', fetcher, 0);
    const b = explainLexCached(plain, 'いい', fetcher, 3);
    release();
    expect((await a)?.gloss_zh).toBe('天气-整句');
    expect((await b)?.gloss_zh).toBe('好-整句');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('ruby cache key normalization, alignSpansToRuby, and reactive upgrades', () => {
  it('normalizes <ruby>, 漢字(かな), {漢字|かな}, and whitespace to the same cache key', () => {
    expect(normalizeSentenceKey('  <ruby>今日<rp>(</rp><rt>きょう</rt><rp>)</rp></ruby>は<ruby>暑<rt>あつ</rt></ruby>いね  ')).toBe('今日は暑いね');
    expect(normalizeSentenceKey('今日(きょう)は暑（あつ）いね')).toBe('今日は暑いね');
    expect(normalizeSentenceKey('{今日|きょう}は暑いね')).toBe('今日は暑いね');

    cacheSentenceLex('<ruby>今日<rt>きょう</rt></ruby>は暑いね', [{ surface: '今日は', gloss_zh: '今天' }]);
    expect(getCachedSentenceLex('今日(きょう)は暑いね')?.[0]?.gloss_zh).toBe('今天');
    expect(getCachedSentenceLex('今日は暑いね')?.[0]?.gloss_zh).toBe('今天');
  });

  it('alignSpansToRuby never splits inside a multi-character ruby pair', () => {
    const parts = [
      { base: '今日', rt: 'きょう' },
      { base: 'は' },
      { base: '食', rt: 'た' },
      { base: 'べてみない' },
    ];
    const annotated = [
      { base: '今日', rt: 'きょう', start: 0, end: 2 },
      { base: 'は', rt: '', start: 2, end: 3 },
      { base: '食', rt: 'た', start: 3, end: 4 },
      { base: 'べてみない', rt: '', start: 4, end: 9 },
    ];
    const plain = '今日は食べてみない';
    // Bad token attempting to split inside 今日 (0..1 and 1..3)
    const raw = tokenSpans(plain, [
      { surface: '今', start: 0, end: 1 },
      { surface: '日は', start: 1, end: 3 },
      { surface: '食べてみない', start: 3, end: 9 },
    ]);
    const aligned = alignSpansToRuby(plain, annotated, raw);
    expect(aligned.map((s) => [s.start, s.end])).toEqual([
      [0, 2],
      [2, 3],
      [3, 9],
    ]);

    const units = toWordUnits(parts, [
      { surface: '今日は', start: 0, end: 3, gloss_zh: '今天' },
      { surface: '食べてみない', start: 3, end: 9, gloss_zh: '不尝尝看吗' },
    ]);
    expect(units).toHaveLength(2);
    expect(units[0].phrase).toBe(true);
    expect(units[0].parts).toEqual([{ base: '今日', rt: 'きょう' }, { base: 'は' }]);
    expect(units[1].phrase).toBe(true);
    expect(units[1].parts).toEqual([{ base: '食', rt: 'た' }, { base: 'べてみない' }]);
  });

  it('reactively upgrades mounted BilingualCard, Translation card, and GalgameStage from fallback to sense-group phrase buttons on prefetch', () => {
    const seg = {
      type: 'bilingual' as const,
      ja_plain: '今日は食べてみない？',
      ja: '今日(きょう)は食(た)べてみない？',
      zh: '今天不尝尝看吗？',
    };
    const { container: biContainer } = render(<BilingualCard seg={seg} resolveVoice={vi.fn()} explain={vi.fn()} />);
    // Before prefetch: fallback units (no .k-word-phrase)
    expect(biContainer.querySelectorAll('.k-word-phrase')).toHaveLength(0);
    expect(biContainer.querySelectorAll('.k-word').length).toBeGreaterThanOrEqual(4);

    // Mounted Translation card (InteractiveJa)
    const trCtx = makeCtx({ explain: vi.fn(async () => null) });
    const { container: trContainer } = render(
      <Translation
        data={{
          src_lang: 'zh-CN',
          dst_lang: 'ja',
          source: '今天不尝尝看吗？',
          target: '今日は食べてみない？',
          target_ruby: '今日(きょう)は食(た)べてみない？',
        }}
        ctx={trCtx}
      />,
    );
    expect(trContainer.querySelectorAll('.kc-tr-target .k-word-phrase')).toHaveLength(0);

    // Mounted GalgameStage
    const ggItems: ChatItem[] = [
      { key: 'a1', kind: 'assistant', message_id: 'a1', ts: 1, segments: [seg] },
    ];
    const { container: ggContainer } = render(
      <GalgameStage
        items={ggItems}
        preview={null}
        stateFiles={{}}
        ctx={makeCtx({ modeId: 'galgame', explain: vi.fn(async () => null) })}
        policy="confirm_only"
        onPolicyChange={vi.fn()}
        onPick={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    expect(ggContainer.querySelectorAll('.gg-line .k-word-phrase')).toHaveLength(0);

    // Simulate background prefetch populating the sentence cache
    act(() => {
      cacheSentenceLex('今日は食べてみない？', [
        { surface: '今日は', reading: 'きょうは', start: 0, end: 3, gloss_zh: '今天' },
        { surface: '食べてみない', reading: 'たべてみない', start: 3, end: 9, gloss_zh: '不尝尝看吗' },
      ]);
    });

    // All three mounted components automatically re-rendered into 2 AI sense-group phrase buttons while preserving <ruby>
    for (const root of [biContainer, trContainer.querySelector('.kc-tr-target')!, ggContainer.querySelector('.gg-line')!]) {
      const phrases = Array.from(root.querySelectorAll('.k-word-phrase'));
      expect(phrases).toHaveLength(2);
      expect(phrases[0].querySelector('rt')?.textContent).toBe('きょう');
      expect(phrases[1].querySelector('rt')?.textContent).toBe('た');
      expect(phrases[1].textContent).toBe('食たべてみない');
    }
  });
});

describe('offset-aware matching for duplicate tokens', () => {
  const dupSentence = 'また、またね';
  const dupTokens: LexToken[] = [
    { surface: 'また', reading: 'また', start: 0, end: 2, gloss_zh: '又一次（首现）' },
    { surface: 'また', reading: 'また', start: 3, end: 5, gloss_zh: '下次再见（次现）' },
    { surface: 'ね', reading: 'ね', start: 5, end: 6, gloss_zh: '终助词' },
  ];

  it('resolves exact duplicate occurrence via offset in cachedWord, findToken, and BilingualCard taps', () => {
    cacheSentenceLex(dupSentence, dupTokens);
    expect(cachedWord(dupSentence, 'また', 0)?.gloss_zh).toBe('又一次（首现）');
    expect(cachedWord(dupSentence, 'また', 3)?.gloss_zh).toBe('下次再见（次现）');

    const units = toWordUnits([{ base: dupSentence }], dupTokens);
    const first = units.find((u) => u.start === 0)!;
    const second = units.find((u) => u.start === 3)!;
    expect(findToken(first, dupSentence, dupTokens)?.gloss_zh).toBe('又一次（首现）');
    expect(findToken(second, dupSentence, dupTokens)?.gloss_zh).toBe('下次再见（次现）');

    const { container } = render(
      <BilingualCard
        seg={{ type: 'bilingual', ja_plain: dupSentence, zh: '又，回头见' }}
        resolveVoice={vi.fn()}
        explain={vi.fn()}
      />,
    );
    const wordBtns = Array.from(container.querySelectorAll('.k-word')) as HTMLElement[];
    expect(wordBtns.map((w) => w.textContent)).toEqual(['また', 'また', 'ね']);

    act(() => fireEvent.click(wordBtns[1]));
    expect(screen.getByText('下次再见（次现）')).toBeTruthy();

    act(() => fireEvent.click(wordBtns[0]));
    expect(screen.getByText('又一次（首现）')).toBeTruthy();
  });

  it('passes exact offset in explainLexical RPC payload', async () => {
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      text: dupSentence,
      token: dupTokens[1],
      tokens: dupTokens,
      cached: false,
    });
    const res = await explainLexical('s1', dupSentence, 'また', 3);
    expect(rpcSpy).toHaveBeenCalledWith(
      'lexical.explain',
      { session_id: 's1', text: dupSentence, token: 'また', offset: 3 },
      { timeoutMs: 30_000 },
    );
    expect(res?.gloss_zh).toBe('下次再见（次现）');
  });
});

describe('prefetchLexicalLines engine', () => {
  it('debounces 120ms, caps at 4 unique sentences, and passes prefetch: true with noQueue: true', async () => {
    vi.useFakeTimers();
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async (_type, payload) => ({
      prefetched: true,
      cached: false,
      tokens: [{ surface: String(payload.text), gloss_zh: `译:${payload.text}` }],
    }));

    const p1 = prefetchLexicalLines('s1', ['一文目です']);
    await vi.advanceTimersByTimeAsync(60);
    expect(rpcSpy).not.toHaveBeenCalled();

    // Second call within 120ms resets the debounce timer
    const p2 = prefetchLexicalLines('s1', [
      '一(いち)文目です',
      '一文目です', // duplicate after ruby normalization
      '二文目です',
      '三文目です',
      '四文目です',
      '五文目です', // over batch max (4)
      '六文目です',
    ]);
    await p1; // superseded promise resolves cleanly

    await vi.advanceTimersByTimeAsync(PREFETCH_DEBOUNCE_MS - 10);
    expect(rpcSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20);
    await p2;

    expect(rpcSpy).toHaveBeenCalledTimes(4);
    const texts = rpcSpy.mock.calls.map((c) => c[1].text);
    expect(texts).toEqual(['一文目です', '二文目です', '三文目です', '四文目です']);
    for (const call of rpcSpy.mock.calls) {
      expect(call[0]).toBe('lexical.explain');
      expect(call[1]).toMatchObject({ session_id: 's1', prefetch: true });
      expect(call[1]).not.toHaveProperty('token');
      expect(call[2]).toEqual({ timeoutMs: 30_000, noQueue: true });
    }

    // Re-calling with already-prefetched lines sends zero RPCs
    await prefetchLexicalLines('s1', ['一文目です', '二文目です'], { immediate: true });
    expect(rpcSpy).toHaveBeenCalledTimes(4);
  });

  it('caps concurrent workers at 2', async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];

    vi.spyOn(kesoku, 'rpc').mockImplementation(async (_type, payload) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => resolvers.push(r));
      active -= 1;
      return { prefetched: true, tokens: [{ surface: String(payload.text), gloss_zh: 'ok' }] };
    });

    const done = prefetchLexicalLines('s1', ['文1', '文2', '文3', '文4'], { immediate: true });
    // Flush microtasks so workers start
    await Promise.resolve();
    expect(active).toBe(2);
    expect(peak).toBe(2);

    while (resolvers.length) {
      const r = resolvers.shift()!;
      r();
      await Promise.resolve();
      await Promise.resolve();
    }
    await done;
    expect(peak).toBe(2);
    expect(getCachedSentenceLex('文4')).toBeTruthy();
  });

  it('fails silently without toasting and without poisoning PREFETCHED_SENTENCES', async () => {
    let attempt = 0;
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('BUSY');
      return { prefetched: true, tokens: [{ surface: '大丈夫', gloss_zh: '没关系' }] };
    });

    await prefetchLexicalLines('s1', ['大丈夫'], { immediate: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(useStore.getState().toasts).toHaveLength(0);
    expect(getCachedSentenceLex('大丈夫')).toBeUndefined();

    // Retry succeeds because failed sentence was NOT poisoned
    await prefetchLexicalLines('s1', ['大丈夫'], { immediate: true });
    expect(rpcSpy).toHaveBeenCalledTimes(2);
    expect(getCachedSentenceLex('大丈夫')?.[0]?.gloss_zh).toBe('没关系');
  });

  it('invalidates late in-flight responses when clearLexicalCache() increments cacheGen', async () => {
    let releaseFirst!: () => void;
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async (_type, payload) => {
      if (payload.text === '古い文1') {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return { prefetched: true, tokens: [{ surface: String(payload.text), gloss_zh: 'stale' }] };
    });

    const p = prefetchLexicalLines('s1', ['古い文1', '古い文2', '古い文3'], { immediate: true });
    await Promise.resolve();
    expect(rpcSpy).toHaveBeenCalledTimes(2); // 2 workers started 古い文1 & 古い文2

    // Clear cache mid-flight (e.g., logout)
    clearLexicalCache();
    releaseFirst();
    await p;

    // Late response ignored, third queued sentence never fetched
    expect(getCachedSentenceLex('古い文1')).toBeUndefined();
    expect(getCachedSentenceLex('古い文3')).toBeUndefined();
    expect(rpcSpy).toHaveBeenCalledTimes(2);
  });

  it('shares INFLIGHT_SENTENCE promise between background prefetch and interactive tap (zero duplicate RPC)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async () => {
      await gate;
      return {
        prefetched: true,
        tokens: [
          { surface: 'また', start: 0, end: 2, gloss_zh: '首现' },
          { surface: 'また', start: 3, end: 5, gloss_zh: '次现' },
        ],
      };
    });

    const pref = prefetchLexicalLines('s1', ['また、またね'], { immediate: true });
    await Promise.resolve();
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    const interactiveFetcher = vi.fn(async () => ({ surface: 'また', gloss_zh: 'SHOULD_NOT_CALL' }));
    const tapPromise = explainLexCached('また、またね', 'また', interactiveFetcher, 3);

    release();
    const [tok] = await Promise.all([tapPromise, pref]);
    expect(interactiveFetcher).not.toHaveBeenCalled();
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(tok?.gloss_zh).toBe('次现');
  });

  it('falls through to interactive fetcher when an in-flight prefetch fails', async () => {
    let failPrefetch!: (e: Error) => void;
    vi.spyOn(kesoku, 'rpc').mockImplementation(
      () =>
        new Promise((_res, rej) => {
          failPrefetch = rej;
        }),
    );

    const pref = prefetchLexicalLines('s1', ['雨だ'], { immediate: true });
    await Promise.resolve();

    const interactiveFetcher = vi.fn(async () => ({ surface: '雨', gloss_zh: '雨-交互兜底' }));
    const tapPromise = explainLexCached('雨だ', '雨', interactiveFetcher, 0);

    failPrefetch(new Error('BUSY'));
    const [tok] = await Promise.all([tapPromise, pref]);
    expect(interactiveFetcher).toHaveBeenCalledTimes(1);
    expect(tok?.gloss_zh).toBe('雨-交互兜底');
  });
});

describe('<LexCard> per-word breakdown (token.words)', () => {
  it('renders 逐词拆解 / Word breakdown / 語彙分解 when token.words has >= 2 entries', () => {
    const token: LexToken = {
      surface: '食べてみない',
      reading: 'たべてみない',
      pos: '动词短语',
      gloss_zh: '不尝尝看吗',
      words: [
        { surface: '食べて', reading: 'たべて', pos: '动词', lemma: '食べる', conj: 'て形', gloss_zh: '吃' },
        { surface: 'みない', reading: 'みない', pos: '补助动词', lemma: 'みる', conj: '否定形', gloss_zh: '试着做吗' },
      ],
    };

    const { container, rerender } = render(<LexCard token={token} />);
    expect(screen.getByText('逐词拆解')).toBeTruthy();
    const rows = container.querySelectorAll('.k-lex-word-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('.k-lex-word-surf')?.textContent).toBe('食べて');
    expect(rows[0].querySelector('.k-lex-word-read')?.textContent).toBe('たべて');
    expect(rows[0].querySelector('.k-lex-word-pos')?.textContent).toBe('动词');
    expect(rows[0].querySelector('.k-lex-word-meta')?.textContent).toBe('原形 食べる · て形');
    expect(rows[0].querySelector('.k-lex-word-gloss')?.textContent).toBe('吃');
    // Reading equal to surface is omitted
    expect(rows[1].querySelector('.k-lex-word-read')).toBeNull();

    setUiLanguage('en');
    rerender(<LexCard token={token} />);
    expect(screen.getByText('Word breakdown')).toBeTruthy();

    setUiLanguage('ja');
    rerender(<LexCard token={token} />);
    expect(screen.getByText('語彙分解')).toBeTruthy();
  });

  it('shows 1-word breakdown only when it adds new surface/lemma info', () => {
    const redundant: LexToken = {
      surface: '走る',
      lemma: '走る',
      gloss_zh: '跑',
      words: [{ surface: '走る', lemma: '走る', gloss_zh: '跑' }],
    };
    const { container, rerender } = render(<LexCard token={redundant} />);
    expect(container.querySelector('.k-lex-words')).toBeNull();

    const informative: LexToken = {
      surface: '走った',
      gloss_zh: '跑了',
      words: [{ surface: '走った', lemma: '走る', conj: 'た形', gloss_zh: '跑' }],
    };
    rerender(<LexCard token={informative} />);
    expect(container.querySelector('.k-lex-words')).toBeTruthy();
    expect(container.querySelector('.k-lex-word-meta')?.textContent).toContain('原形 走る');
  });
});

describe('automatic prefetch triggers (extractPrefetchableJpLines, MessageList, GalgameStage)', () => {
  it('extractPrefetchableJpLines extracts only from the latest assistant message across bilingual & card surfaces', () => {
    const items: ChatItem[] = [
      {
        key: 'old-a',
        kind: 'assistant',
        message_id: 'old-a',
        ts: 1,
        segments: [{ type: 'bilingual', ja_plain: '古い台詞', zh: '旧台词' } as Segment],
      },
      { key: 'u1', kind: 'user', ts: 2, text: 'hi' },
      {
        key: 'latest-a',
        kind: 'assistant',
        message_id: 'latest-a',
        ts: 3,
        segments: [
          { type: 'bilingual', ja_plain: '海風、冷たいね', ja: '海風(うみかぜ)、冷(つめ)たいね', zh: '海风好凉' } as Segment,
          {
            type: 'bilingual',
            ja_plain: '既にある文',
            zh: '已有词条',
            tokens: [{ surface: '既にある文', gloss_zh: '已分析' }],
          } as Segment,
          {
            type: 'card',
            kind: 'translation',
            data: { src_lang: 'zh-CN', dst_lang: 'ja', source: '谢谢', target: 'ありがとうございます' },
          } as Segment,
          {
            type: 'card',
            kind: 'lesson_card',
            data: {
              examples: [{ ja: '明日(あした)は雨(あめ)が降る。', zh: '明天会下雨' }],
              native: [{ ja: '明日、雨降りそう' }],
            },
          } as Segment,
          {
            type: 'card',
            kind: 'grading',
            data: { pass: true, upgrade: { ja: 'もっといい表現だよ' } },
          } as Segment,
        ],
      },
    ];

    expect(extractPrefetchableJpLines(items)).toEqual([
      '海風、冷たいね',
      'ありがとうございます',
      '明日は雨が降る。',
      '明日、雨降りそう',
      'もっといい表現だよ',
    ]);
  });

  it('MessageList does not prefetch while streaming, prefetches once finalized, and does not re-fire on unrelated re-renders', async () => {
    vi.useFakeTimers();
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      prefetched: true,
      tokens: [{ surface: 'おはよう', gloss_zh: '早上好' }],
    });

    const msg: ChatItem = {
      key: 'm1',
      kind: 'assistant',
      message_id: 'm1',
      ts: 1,
      segments: [{ type: 'bilingual', ja_plain: 'おはよう', zh: '早上好' } as Segment],
    };

    // Start while a turn is actively streaming
    useStore.setState({
      items: { s1: [msg] },
      previews: { s1: { turn_id: 't1', round_id: 0, text: '生成中...', thought: '', startedAt: 1 } },
    });

    const { rerender } = render(<MessageList sessionId="s1" modeId="chat" />);
    await vi.advanceTimersByTimeAsync(200);
    expect(rpcSpy).not.toHaveBeenCalled();

    // Turn finalizes (preview cleared)
    act(() => {
      useStore.setState({ previews: { s1: undefined } });
    });
    await vi.advanceTimersByTimeAsync(PREFETCH_DEBOUNCE_MS + 20);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith(
      'lexical.explain',
      { session_id: 's1', text: 'おはよう', prefetch: true },
      { timeoutMs: 30_000, noQueue: true },
    );

    // Unrelated re-render does not re-trigger
    rerender(<MessageList sessionId="s1" modeId="chat" readOnly />);
    await vi.advanceTimersByTimeAsync(200);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
  });

  it('GalgameStage prefetches finalized bilingual lines, skips while streaming, and passes offset on tap', async () => {
    vi.useFakeTimers();
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      prefetched: true,
      tokens: [
        { surface: 'また', start: 0, end: 2, gloss_zh: '再一次' },
        { surface: 'また', start: 3, end: 5, gloss_zh: '回头再见' },
      ],
    });

    const items: ChatItem[] = [
      {
        key: 'g1',
        kind: 'assistant',
        message_id: 'g1',
        ts: 1,
        segments: [{ type: 'bilingual', ja_plain: 'また、またね', zh: '又，回头见' } as Segment],
      },
    ];

    const explainMock = vi.fn(async (_t: string, tok: string) => ({ surface: tok, gloss_zh: 'tapped' }));
    const ctx = makeCtx({ sessionId: 's-gg', modeId: 'galgame', explain: explainMock });

    const { rerender, container } = render(
      <GalgameStage
        items={items}
        preview={{ turn_id: 't1', round_id: 0, text: '```bilingual\nja: 途中', thought: '', startedAt: 1 }}
        stateFiles={{}}
        ctx={ctx}
        policy="confirm_only"
        onPolicyChange={vi.fn()}
        onPick={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(rpcSpy).not.toHaveBeenCalled();

    // Streaming completes
    rerender(
      <GalgameStage
        items={items}
        preview={null}
        stateFiles={{}}
        ctx={ctx}
        policy="confirm_only"
        onPolicyChange={vi.fn()}
        onPick={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(PREFETCH_DEBOUNCE_MS + 20);
    expect(rpcSpy).toHaveBeenCalledWith(
      'lexical.explain',
      { session_id: 's-gg', text: 'また、またね', prefetch: true },
      { timeoutMs: 30_000, noQueue: true },
    );

    // Tapping the 2nd また resolves instantly from prefetched cache without calling explainMock
    const words = Array.from(container.querySelectorAll('.gg-line .k-word')) as HTMLElement[];
    expect(words.map((w) => w.textContent)).toEqual(['また', 'また', 'ね']);
    act(() => fireEvent.click(words[1]));
    expect(screen.getByText('回头再见')).toBeTruthy();
    expect(explainMock).not.toHaveBeenCalled();

    // Close the open LexCard, clear cache, then tap the 2nd chunk in GalgameStage → passes offset 3 to ctx.explain
    act(() => fireEvent.click(words[1]));
    act(() => clearLexicalCache());
    const fallbackWords = Array.from(container.querySelectorAll('.gg-line .k-word')) as HTMLElement[];
    await act(async () => fireEvent.click(fallbackWords[1]));
    expect(explainMock).toHaveBeenCalledWith('また、またね', 'またね', 3);
  });
});

describe('edge cases & hardening (BUSY retry, leadWs shift, idempotent ruby strip, length guards, LRU sync, LessonCard tokens)', () => {
  it('retries a BUSY prefetch once after backoff and cancels retry on clearLexicalCache', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new RpcError('BUSY', 'prefetch busy');
      return { prefetched: true, tokens: [{ surface: '文三です', gloss_zh: '第三句' }] };
    });

    await prefetchLexicalLines('s1', ['文三です'], { immediate: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(getCachedSentenceLex('文三です')).toBeUndefined();

    await vi.advanceTimersByTimeAsync(PREFETCH_BUSY_RETRY_MS);
    expect(rpcSpy).toHaveBeenCalledTimes(2);
    expect(getCachedSentenceLex('文三です')?.[0]?.gloss_zh).toBe('第三句');

    // If cache is cleared during backoff, the scheduled retry is cancelled
    rpcSpy.mockClear();
    rpcSpy.mockRejectedValue(new RpcError('BUSY', 'still busy'));
    await prefetchLexicalLines('s1', ['文四です'], { immediate: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    clearLexicalCache();
    await vi.advanceTimersByTimeAsync(PREFETCH_BUSY_RETRY_MS + 100);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
  });

  it('shifts fallback explicit spans by leading whitespace in tokenSpans', () => {
    const spans = tokenSpans('  今日は晴れ', [{ surface: '今日わ', start: 0, end: 3 }]);
    expect(spans).toHaveLength(1);
    expect(spans[0].start).toBe(2);
    expect(spans[0].end).toBe(5);
    expect('  今日は晴れ'.slice(spans[0].start, spans[0].end)).toBe('今日は');
  });

  it('normalizeSentenceKey is idempotent even for chained ruby parentheses', () => {
    const first = normalizeSentenceKey('日本(にほん)(にっぽん)');
    expect(first).toBe('日本');
    expect(normalizeSentenceKey(first)).toBe(first);
  });

  it('guards against oversized text (>2000) in prefetch and clamps oversized token (>100) in explainLexical', async () => {
    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      token: { surface: 'あ'.repeat(LEXICAL_TOKEN_MAX_CHARS), gloss_zh: 'ok' },
      tokens: [],
    });
    const huge = 'あ'.repeat(LEXICAL_TEXT_MAX_CHARS + 50);
    await prefetchLexicalLines('s1', [huge], { immediate: true });
    expect(rpcSpy).not.toHaveBeenCalled();

    const longTok = 'い'.repeat(LEXICAL_TOKEN_MAX_CHARS + 20);
    await explainLexical('s1', huge, longTok, 0);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    const sentPayload = rpcSpy.mock.calls[0][1];
    expect(String(sentPayload.text).length).toBe(LEXICAL_TEXT_MAX_CHARS);
    expect(String(sentPayload.token).length).toBe(LEXICAL_TOKEN_MAX_CHARS);
  });

  it('removes evicted sentences from PREFETCHED_SENTENCES when SENTENCE_LEX_CACHE hits LRU cap', () => {
    for (let i = 0; i < SENTENCE_LEX_MAX; i++) {
      const s = `文${i}です`;
      cacheSentenceLex(s, [{ surface: s, gloss_zh: `g${i}` }]);
      markPrefetchedSentence(s);
    }
    expect(isPrefetchedSentence('文0です')).toBe(true);

    // One more entry evicts 文0です from SENTENCE_LEX_CACHE and must also drop it from PREFETCHED_SENTENCES
    cacheSentenceLex('新文です', [{ surface: '新文です', gloss_zh: 'new' }]);
    expect(getCachedSentenceLex('文0です')).toBeUndefined();
    expect(isPrefetchedSentence('文0です')).toBe(false);
  });

  it('LessonCard passes bundled line tokens into interactive <Ja> for zero-RPC phrase grouping', () => {
    const explain = vi.fn(async () => null);
    const ctx = makeCtx({ explain });
    const { container } = render(
      <LessonCard
        data={{
          title: 'テスト',
          examples: [
            {
              ja: '明日は雨だ',
              zh: '明天有雨',
              tokens: [
                { surface: '明日は', start: 0, end: 3, gloss_zh: '明天' },
                { surface: '雨だ', start: 3, end: 5, gloss_zh: '是雨' },
              ],
            },
          ],
        }}
        ctx={ctx}
      />,
    );
    const phrases = Array.from(container.querySelectorAll('.k-word-phrase')) as HTMLElement[];
    expect(phrases.map((el) => el.textContent)).toEqual(['明日は', '雨だ']);
    act(() => fireEvent.click(phrases[1]));
    expect(screen.getByText('是雨')).toBeTruthy();
    expect(explain).not.toHaveBeenCalled();
  });

  it('does not delete a newer lexInflight entry when a stale pre-clear request settles', async () => {
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldFetcher = vi.fn(
      () =>
        new Promise<LexToken | null>((r) => {
          releaseOld = () => r({ surface: '猫', gloss_zh: 'old' });
        }),
    );
    const newFetcher = vi.fn(
      () =>
        new Promise<LexToken | null>((r) => {
          releaseNew = () => r({ surface: '猫', gloss_zh: 'new' });
        }),
    );

    const pOld = explainLexCached('猫がいる', '猫', oldFetcher, 0);
    await Promise.resolve();
    clearLexicalCache();
    const pNew1 = explainLexCached('猫がいる', '猫', newFetcher, 0);
    await Promise.resolve();
    // Old settles while pNew1 is still in-flight
    releaseOld();
    await pOld;

    // A second caller for the same word must still share pNew1 (not fire a 3rd fetcher)
    const shouldNotRun = vi.fn(async () => ({ surface: '猫', gloss_zh: 'dup' }));
    const pNew2 = explainLexCached('猫がいる', '猫', shouldNotRun, 0);
    releaseNew();
    const [r1, r2] = await Promise.all([pNew1, pNew2]);
    expect(r1?.gloss_zh).toBe('new');
    expect(r2?.gloss_zh).toBe('new');
    expect(shouldNotRun).not.toHaveBeenCalled();
  });
});
