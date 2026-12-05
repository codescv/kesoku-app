import { describe, expect, it } from 'vitest';
import type { BilingualSegment, Segment } from '@kesoku/protocol';
import { DEFAULT_PAGE_WEIGHT, buildStoryPages, buildStreamingStoryPages, computePageBudget, sanitizeStreamingRuby, splitNarrationMarkdown, visualWeight } from '../../src/features/modes/galgame/paginate';

describe('galgame paginate helpers', () => {
  it('computes visualWeight with full-width CJK = 1 and half-width ASCII = 0.55 while ignoring inline markers', () => {
    expect(visualWeight('')).toBe(0);
    expect(visualWeight('你好')).toBe(2);
    expect(visualWeight('**你好**')).toBe(2);
    expect(visualWeight('abc')).toBeCloseTo(1.65, 2);
  });

  it('returns DEFAULT_PAGE_WEIGHT for zero/unmeasured dimensions and scales cleanly for real boxes', () => {
    expect(computePageBudget(0, 0, 16)).toBe(DEFAULT_PAGE_WEIGHT);
    expect(computePageBudget(340, 139, 16)).toBeGreaterThanOrEqual(60);
    expect(computePageBudget(340, 139, 16)).toBeLessThanOrEqual(95);
    expect(computePageBudget(325, 114, 16)).toBeGreaterThanOrEqual(45);
    expect(computePageBudget(325, 114, 16)).toBeLessThan(computePageBudget(340, 139, 16));
    expect(computePageBudget(200, 70, 16)).toBeGreaterThanOrEqual(28);
  });

  it('splits long CJK paragraphs cleanly on sentence boundaries keeping closing quotes attached', () => {
    const s1 = '傍晚的商店街亮起了一盏盏暖黄色的灯。';
    const s2 = '她看着站台对面的电车，轻轻问道：「明天也会下这么大的雨吗？」';
    const s3 = '风把伞檐吹得微微晃动。';
    const pages = splitNarrationMarkdown(`${s1}${s2}${s3}`, 42);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    // Closing quote stays with s2, never stranded on the next page.
    const joined = pages.join('');
    expect(joined).toBe(`${s1}${s2}${s3}`);
    for (const p of pages) {
      expect(p.startsWith('」')).toBe(false);
      expect(p.startsWith('。')).toBe(false);
    }
  });

  it('falls back to clause boundaries when a single sentence exceeds budget without breaking protected inline markdown', () => {
    const longSentence =
      '她把怀里那摞刚从**旧书店「风之谷」**买回来的推理小说小心地抱紧，站在屋檐下避开滴滴答答落下的雨珠，微微侧过头微笑着等你走近。';
    const pages = splitNarrationMarkdown(longSentence, 35);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    // Protected bold span stays intact in one chunk rather than breaking `**` across pages.
    expect(pages.some((p) => p.includes('**旧书店「风之谷」**'))).toBe(true);
    expect(pages.join('')).toBe(longSentence);
  });

  it('preserves atomic markdown blocks (code fences, lists, blockquotes, tables, spoilers) intact', () => {
    const md = '第一段话很短。\n\n- 选项甲\n- 选项乙\n\n> 「引用」\n\n||隐藏内容。这里的句号不会拆开||';
    const pages = splitNarrationMarkdown(md, 24);
    expect(pages).toContain('第一段话很短。');
    expect(pages).toContain('- 选项甲\n- 选项乙');
    expect(pages).toContain('> 「引用」');
    expect(pages).toContain('||隐藏内容。这里的句号不会拆开||');
  });

  it('builds ordered StoryPage list tracking speaker transitions and headerVoiceSeg exclusion', () => {
    const v1: BilingualSegment = { type: 'bilingual', ja_plain: 'おはよう', zh: '早上好', speaker: 'Mio', voice: { object: 'v1.ogg' } };
    const v2: BilingualSegment = { type: 'bilingual', ja_plain: 'こんにちは', zh: '你好', speaker: 'Rin', voice: { object: 'v2.ogg' } };
    const segs: Array<Extract<Segment, { type: 'text' | 'bilingual' | 'file' }>> = [
      { type: 'text', markdown: '风吹过站台。' },
      v1,
      v2,
      { type: 'file', object: 'stickers/hi.gif', mime: 'image/gif' },
    ];
    const pages = buildStoryPages(segs, {
      turnItem: undefined,
      defaultSpeaker: 'Mio',
      headerVoiceSeg: null,
      maxWeight: 72,
      resolveSpeaker: (sp) => (typeof sp === 'string' && sp ? sp : 'Mio'),
      hasVoice: (s) => !!s.voice,
    });
    expect(pages.map((p) => [p.kind, p.speaker])).toEqual([
      ['narration', 'Mio'],
      ['speech', 'Mio'],
      ['speech', 'Rin'],
      ['sticker', 'Mio'],
    ]);
    expect(pages[1]?.kind === 'speech' && pages[1].showSpeaker).toBe(false);
    expect(pages[2]?.kind === 'speech' && pages[2].showSpeaker).toBe(true);
  });

  it('sanitizes partial trailing ruby / HTML tags during streaming without dropping valid prior furigana', () => {
    expect(sanitizeStreamingRuby('ちょっと、<ruby>山<rt>やま</rt></ruby>の<ruby>上<rt>う')).toBe('ちょっと、<ruby>山<rt>やま</rt></ruby>の上');
    expect(sanitizeStreamingRuby('<ruby>海<rp>(</rp><rt>うみ')).toBe('海');
    expect(sanitizeStreamingRuby('ちょっと、<ruby')).toBe('ちょっと、');
    expect(sanitizeStreamingRuby('<ruby>海<rt>うみ</rt></ruby>へ')).toBe('<ruby>海<rt>うみ</rt></ruby>へ');
  });

  it('builds incremental StoryPage list from streamText including open bilingual lines, speakers, and stickers', () => {
    const longPara =
      '傍晚的风轻轻吹过站台，商店街亮起了一盏盏暖黄色的灯。她站在屋檐下微笑着挥挥手，把伞稍微往你这边倾斜了一些。';
    const raw =
      `${longPara}\n\n` +
      '```card\nkind: status\ntitle: hidden\n```\n\n' +
      '```bilingual\nspeaker: Mio\nja: 「おはよう」\nzh: 早上好\n```\n\n' +
      '[file:roles/mio/stickers/01_hi.gif]\n' +
      '[file:cg/scene.png]\n\n' +
      '```bilingual\nspeaker: Rin\nruby: 「<ruby>今日<rt>きょう</rt></ruby>は<ruby>海<rt>う';
    const pages = buildStreamingStoryPages(raw, {
      defaultSpeaker: 'Mio',
      maxWeight: 38,
      resolveSpeaker: (sp) => (typeof sp === 'string' && sp ? sp : 'Mio'),
      isSticker: (ref) => ref.includes('stickers/'),
    });
    expect(pages.filter((p) => p.kind === 'narration').length).toBeGreaterThanOrEqual(2);
    const speeches = pages.filter((p) => p.kind === 'streaming-speech');
    expect(speeches).toHaveLength(2);
    expect(speeches[0]).toMatchObject({ kind: 'streaming-speech', jaPlain: 'おはよう', zh: '早上好', closed: true, speaker: 'Mio', showSpeaker: false });
    expect(speeches[1]).toMatchObject({ kind: 'streaming-speech', jaSource: '<ruby>今日<rt>きょう</rt></ruby>は海', jaPlain: '今日は海', closed: false, speaker: 'Rin', showSpeaker: true });
    const stickers = pages.filter((p) => p.kind === 'sticker');
    expect(stickers).toHaveLength(1);
    expect(stickers[0]).toMatchObject({ kind: 'sticker', seg: { type: 'file', ref: 'roles/mio/stickers/01_hi.gif' } });
    // Empty open bilingual fence before ja/ruby arrives produces no blank page.
    expect(buildStreamingStoryPages('```bilingual\nspeaker: Mio\n', { defaultSpeaker: 'Mio', maxWeight: 72, resolveSpeaker: () => 'Mio' })).toEqual([]);
  });
});
