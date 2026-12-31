import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, cleanup, act } from '@testing-library/react';
import { afterEach } from 'vitest';
import { alignRuby, fromRubySpec, parseRubyNotation, partsToPlain, resolveRubyParts, stripRubyNotation } from '../src/ruby';
import { RubyText } from '../src/RubyText';
import { VoicePill } from '../src/VoicePill';
import { Segmented } from '../src/primitives';
import { setUiLanguage } from '../src';
import { beforeAll as __beforeAll, afterAll as __afterAll } from 'vitest';

__beforeAll(() => setUiLanguage('zh-CN'));
__afterAll(() => setUiLanguage('system'));

afterEach(() => cleanup());

describe('ruby notation parser', () => {
  it('parses 漢字(かな) with half- and full-width parens', () => {
    expect(parseRubyNotation('今日(きょう)は良（よ）い天気(てんき)')).toEqual([
      { base: '今日', rt: 'きょう' },
      { base: 'は' },
      { base: '良', rt: 'よ' },
      { base: 'い' },
      { base: '天気', rt: 'てんき' },
    ]);
  });
  it('keeps non-kana parentheses as text', () => {
    expect(parseRubyNotation('東京(Tokyo)へ')).toEqual([{ base: '東京(Tokyo)へ' }]);
    expect(parseRubyNotation('价格(500円)')).toEqual([{ base: '价格(500円)' }]);
  });
  it('supports aozora ｜base《rt》', () => {
    expect(parseRubyNotation('｜飛鳥《あすか》です')).toEqual([{ base: '飛鳥', rt: 'あすか' }, { base: 'です' }]);
  });
  it('strips notation to plain text', () => {
    expect(stripRubyNotation('今日(きょう)は')).toBe('今日は');
    expect(partsToPlain(parseRubyNotation(''))).toBe('');
  });
});

describe('explicit ruby specs', () => {
  it('aligns [{base, rt}] sequentially', () => {
    expect(alignRuby('今日は今日', [{ base: '今日', rt: 'きょう' }, { base: '今日', rt: 'こんにち' }])).toEqual([
      { base: '今日', rt: 'きょう' },
      { base: 'は' },
      { base: '今日', rt: 'こんにち' },
    ]);
  });
  it('accepts tuples and maps', () => {
    expect(fromRubySpec('天気がいい', [['天気', 'てんき']])).toEqual([{ base: '天気', rt: 'てんき' }, { base: 'がいい' }]);
    expect(fromRubySpec('天気と天気', { 天気: 'てんき' })).toEqual([
      { base: '天気', rt: 'てんき' },
      { base: 'と' },
      { base: '天気', rt: 'てんき' },
    ]);
  });
  it('prefers engine ruby_parts, then ruby, then ja notation', () => {
    expect(resolveRubyParts({ ja_plain: '今日', ruby_parts: [{ base: '今日', rt: 'きょう' }] })).toEqual([{ base: '今日', rt: 'きょう' }]);
    expect(resolveRubyParts({ ja_plain: '今日', ruby: [{ base: '今日', rt: 'きょう' }] })).toEqual([{ base: '今日', rt: 'きょう' }]);
    expect(resolveRubyParts({ ja_plain: '今日', ja: '今日(きょう)' })).toEqual([{ base: '今日', rt: 'きょう' }]);
    expect(resolveRubyParts({ ja: '今日(きょう)は' })).toEqual([{ base: '今日', rt: 'きょう' }, { base: 'は' }]);
  });
  it('falls back from unannotated ruby_parts to HTML <ruby> in seg.ruby (even with partial ja mismatch)', () => {
    expect(
      resolveRubyParts({
        ja_plain: 'ちょっと、山の上は寒い',
        ruby_parts: [{ base: 'ちょっと、山の上は寒い' }],
        ruby: 'ちょっと、<ruby>山<rt>やま</rt></ruby>の<ruby>上<rt>うえ</rt></ruby>は<ruby>寒<rt>さむ</rt></ruby>い',
      }),
    ).toEqual([
      { base: 'ちょっと、' },
      { base: '山', rt: 'やま' },
      { base: 'の' },
      { base: '上', rt: 'うえ' },
      { base: 'は' },
      { base: '寒', rt: 'さむ' },
      { base: 'い' },
    ]);
    expect(
      resolveRubyParts({
        ja_plain: '暖かい……シャオジャン、足、冷たい？',
        ruby_parts: [{ base: '暖かい……シャオジャン、足、冷たい？' }],
        ruby: '<ruby>暖<rt>あたた</rt></ruby>かい……<ruby>小張<rt>シャオジャン</rt></ruby>、<ruby>足<rt>あし</rt></ruby>、<ruby>冷<rt>つめ</rt></ruby>たい？',
      }),
    ).toEqual([
      { base: '暖', rt: 'あたた' },
      { base: 'かい……シャオジャン、' },
      { base: '足', rt: 'あし' },
      { base: '、' },
      { base: '冷', rt: 'つめ' },
      { base: 'たい？' },
    ]);
  });
});

describe('<RubyText>', () => {
  it('renders real <ruby>/<rt> elements and escapes markup', () => {
    const { container } = render(<RubyText parts={[{ base: '<b>今日</b>', rt: 'きょう' }, { base: '<img src=x onerror=1>' }]} />);
    expect(container.querySelector('ruby')).not.toBeNull();
    expect(container.querySelector('rt')?.textContent).toBe('きょう');
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=1>');
    expect(container.firstElementChild?.getAttribute('lang')).toBe('ja');
  });
  it('makes parts tappable when onPartClick is set and marks ruby-bearing words with has-ruby', () => {
    const onPart = vi.fn();
    const { container } = render(
      <RubyText
        parts={[
          { base: '今日', rt: 'きょう' },
          { base: 'は' },
          { base: '食べちゃった', phrase: true, parts: [{ base: '食', rt: 'た' }, { base: 'べちゃった' }] },
          { base: 'かな', rt: 'ignored', parts: [{ base: 'かな' }] },
        ]}
        onPartClick={onPart}
        activeIndex={2}
      />,
    );
    const words = container.querySelectorAll('.k-word');
    expect(words).toHaveLength(4);
    expect(words[0]!.classList.contains('has-ruby')).toBe(true);
    expect(words[1]!.classList.contains('has-ruby')).toBe(false);
    expect(words[2]!.classList.contains('has-ruby')).toBe(true);
    expect(words[2]!.classList.contains('k-word-phrase')).toBe(true);
    expect(words[2]!.classList.contains('is-active')).toBe(true);
    expect(words[3]!.classList.contains('has-ruby')).toBe(false);
    fireEvent.click(screen.getAllByRole('button')[1]);
    expect(onPart).toHaveBeenCalledWith({ base: 'は' }, 1);
  });
});

describe('<VoicePill> tap-to-play', () => {
  it('never resolves the URL or creates audio before the tap', async () => {
    const resolveUrl = vi.fn(async () => 'https://example.test/a.m4a');
    const play = vi.fn(async () => {});
    const createAudio = vi.fn(() => ({ play, pause: vi.fn(), preload: '', currentTime: 0 }) as unknown as HTMLAudioElement);
    render(<VoicePill resolveUrl={resolveUrl} durationMs={4000} createAudio={createAudio} />);
    const btn = screen.getByRole('button');
    expect(btn.querySelector('[data-ui-icon="play"]')).toBeTruthy();
    expect(btn.textContent).toContain('0:04');
    expect(btn.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(resolveUrl).not.toHaveBeenCalled();
    expect(createAudio).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    expect(createAudio).toHaveBeenCalledWith('https://example.test/a.m4a');
    expect(play).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute('data-state')).toBe('playing');
    expect(btn.querySelector('[data-ui-icon="pause"]')).toBeTruthy();
  });
  it('drops the cached clip when preloadKey changes so a new preset never replays the old audio', async () => {
    const resolveUrl = vi.fn(async () => `https://example.test/${resolveUrl.mock.calls.length}.m4a`);
    const created: string[] = [];
    const createAudio = vi.fn((url: string) => {
      created.push(url);
      const a = { play: vi.fn(async () => {}), pause: vi.fn(), preload: '', currentTime: 0 } as unknown as HTMLAudioElement;
      return a;
    });
    const { rerender } = render(<VoicePill resolveUrl={resolveUrl} createAudio={createAudio} preloadKey="asuka:cherry" label="试听" />);
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    // Stop, then switch preset.
    await act(async () => fireEvent.click(screen.getByRole('button')));
    rerender(<VoicePill resolveUrl={resolveUrl} createAudio={createAudio} preloadKey="asuka:serena" label="试听" />);
    expect(screen.getByRole('button').getAttribute('data-state')).toBe('idle');
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(resolveUrl).toHaveBeenCalledTimes(2);
    expect(created).toEqual(['https://example.test/1.m4a', 'https://example.test/2.m4a']);
  });
  it('a second pill stops the first (only one plays)', async () => {
    const pauseA = vi.fn();
    const mk = (pause: () => void) => () => ({ play: vi.fn(async () => {}), pause, preload: '', currentTime: 0 }) as unknown as HTMLAudioElement;
    render(
      <>
        <VoicePill resolveUrl={async () => 'a'} createAudio={mk(pauseA)} label="A" />
        <VoicePill resolveUrl={async () => 'b'} createAudio={mk(vi.fn())} label="B" />
      </>,
    );
    const [a, b] = screen.getAllByRole('button');
    await act(async () => fireEvent.click(a));
    await act(async () => fireEvent.click(b));
    expect(pauseA).toHaveBeenCalled();
    expect(a.getAttribute('data-state')).toBe('idle');
  });
});

describe('<VoicePill> eager preload + pending synthesis', () => {
  const mkAudio = () => {
    const el = { play: vi.fn(async () => {}), pause: vi.fn(), load: vi.fn(), preload: '', currentTime: 0, duration: NaN } as unknown as HTMLAudioElement & {
      play: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
    };
    return el;
  };

  it('preload buffers the clip (preload=auto, load()) without playing, then plays instantly on tap', async () => {
    const resolveUrl = vi.fn(async () => 'https://example.test/v.wav');
    const el = mkAudio();
    const createAudio = vi.fn(() => el);
    render(<VoicePill resolveUrl={resolveUrl} createAudio={createAudio} preload preloadKey="k1" />);
    await act(async () => {});
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    expect(createAudio).toHaveBeenCalledWith('https://example.test/v.wav');
    expect(el.preload).toBe('auto');
    expect(el.load).toHaveBeenCalled();
    expect(el.play).not.toHaveBeenCalled();
    // metadata arrives → duration shown even without server duration_ms
    (el as unknown as { duration: number }).duration = 5.2;
    await act(async () => el.onloadedmetadata?.(new Event('loadedmetadata')));
    expect(screen.getByRole('button').textContent).toContain('0:05');
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(resolveUrl).toHaveBeenCalledTimes(1); // reused the buffered element
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button').getAttribute('data-state')).toBe('playing');
  });

  it('a tap mid-preload awaits the same in-flight resolution', async () => {
    let release!: (u: string) => void;
    const resolveUrl = vi.fn(() => new Promise<string>((r) => (release = r)));
    const el = mkAudio();
    render(<VoicePill resolveUrl={resolveUrl} createAudio={() => el} preload />);
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    await act(async () => release('u'));
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it('without preload nothing is fetched on mount (role previews)', async () => {
    const resolveUrl = vi.fn(async () => 'x');
    render(<VoicePill resolveUrl={resolveUrl} label="点击试听" />);
    await act(async () => {});
    expect(resolveUrl).not.toHaveBeenCalled();
  });

  it('pending shows 合成中…; a tap queues, a second tap cancels', async () => {
    const resolveUrl = vi.fn(async () => 'x');
    const el = mkAudio();
    const { rerender } = render(<VoicePill resolveUrl={resolveUrl} createAudio={() => el} pending preload />);
    const btn = screen.getByRole('button');
    expect(btn.getAttribute('data-state')).toBe('pending');
    expect(btn.querySelector('[data-ui-icon="clock"]')).toBeTruthy();
    expect(btn.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(btn.textContent).toContain('合成中…');
    expect(resolveUrl).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(btn));
    expect(btn.getAttribute('data-state')).toBe('queued');
    expect(btn.textContent).toContain('合成完即播');
    await act(async () => fireEvent.click(btn));
    expect(btn.getAttribute('data-state')).toBe('pending');
    // ready without a queued tap → buffered but NOT played
    rerender(<VoicePill resolveUrl={resolveUrl} createAudio={() => el} pending={false} preload preloadKey="ready" />);
    await act(async () => {});
    expect(el.play).not.toHaveBeenCalled();
    expect(screen.getByRole('button').getAttribute('data-state')).toBe('idle');
  });

  it('a queued tap auto-plays as soon as synthesis finishes', async () => {
    const resolveUrl = vi.fn(async () => 'x');
    const el = mkAudio();
    const { rerender } = render(<VoicePill resolveUrl={resolveUrl} createAudio={() => el} pending />);
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(el.play).not.toHaveBeenCalled();
    rerender(<VoicePill resolveUrl={resolveUrl} createAudio={() => el} pending={false} preload preloadKey="ready" />);
    await act(async () => {});
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button').getAttribute('data-state')).toBe('playing');
  });

  it('failed renders a disabled 语音失败 pill with flat vector alert icon', () => {
    render(<VoicePill resolveUrl={async () => 'x'} failed />);
    const btn = screen.getByRole('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('data-state')).toBe('failed');
    expect(btn.querySelector('[data-ui-icon="alert"]')).toBeTruthy();
    expect(btn.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(btn.textContent).toContain('语音失败');
  });
});

describe('<Segmented>', () => {
  it('marks the selected option and calls onChange', () => {
    const onChange = vi.fn();
    render(
      <Segmented
        value="confirm_only"
        onChange={onChange}
        options={[
          { value: 'full', label: '自动' },
          { value: 'confirm_only', label: '确认' },
          { value: 'isolated', label: '忽略' },
        ]}
      />,
    );
    expect(screen.getByRole('radio', { name: '确认' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: '忽略' }));
    expect(onChange).toHaveBeenCalledWith('isolated');
  });
});
