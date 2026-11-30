import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Markdown, normalizeHtmlBreaks, parseBlocks, renderLinesWithBreaks } from '../src/features/segments/Markdown';
import { GalgameStage } from '../src/features/modes/galgame/GalgameStage';
import { StreamingPreview } from '../src/features/stream/StreamingPreview';
import { LessonCard } from '../src/features/cards/kinds/LessonCard';
import { Grading } from '../src/features/cards/kinds/Grading';
import { makeCtx } from './cards/ctx';

afterEach(() => cleanup());

const SHOT2 = [
  '### ① 原文',
  '> 森(もり)さんは　毎晩(まいばん)　テレビを　見(み)る。',
  '> 甲(こう)：明日(あした)　ボーリングに　行(い)かない？ / 乙(おつ)：ごめん。　明日(あした)は　仕事(しごと)が　あるから…',
  '<spoiler>森先生每天晚上看电视。',
  '甲：明天去打保龄球怎么样？ / 乙：抱歉，明天还有工作……</spoiler>',
].join('\n');

describe('Markdown multi-line <spoiler>', () => {
  it('parses a spoiler opening with text and closing on a later line as a spoiler block', () => {
    const blocks = parseBlocks(SHOT2);
    expect(blocks.map((b) => b.t)).toEqual(['h', 'quote', 'spoiler']);
    const sp = blocks[2] as { t: 'spoiler'; lines: string[]; body: string };
    expect(sp.body).toBe('森先生每天晚上看电视。\n甲：明天去打保龄球怎么样？ / 乙：抱歉，明天还有工作……');
    expect(sp.lines).toHaveLength(2);
  });

  it('renders the screenshot sample with no literal tags and a <br /> inside the Spoiler', () => {
    const { container } = render(<Markdown text={SHOT2} />);
    expect(container.textContent).not.toMatch(/<\/?spoiler>/i);
    const sp = container.querySelector('.k-spoiler')!;
    expect(sp).toBeTruthy();
    expect(sp.querySelectorAll('br').length).toBe(1);
    expect(sp.textContent).toContain('森先生每天晚上看电视。');
    expect(sp.textContent).toContain('乙：抱歉，明天还有工作……');
    expect(container.querySelector('blockquote ruby')).toBeTruthy();
  });

  it('keeps blank lines inside block spoilers and supports the legacy lone-tag form', () => {
    const b = parseBlocks('<spoiler>第一行\n\n第三行\n</spoiler>');
    expect(b).toHaveLength(1);
    expect((b[0] as { body: string }).body).toBe('第一行\n\n第三行');
    const legacy = parseBlocks('<spoiler>\nA\nB\n</spoiler>\nafter');
    expect(legacy.map((x) => x.t)).toEqual(['spoiler', 'p']);
    expect((legacy[0] as { lines: string[] }).lines).toEqual(['A', 'B']);
  });

  it('matches spoilers spanning lines inside a paragraph and a blockquote', () => {
    const { container } = render(<Markdown text={'前文 <spoiler>行一\n行二</spoiler> 后文\n\n> 引用 ||甲\n> 乙|| 结束'} />);
    expect(container.textContent).not.toMatch(/<\/?spoiler>|\|\|/);
    const spoilers = container.querySelectorAll('.k-spoiler');
    expect(spoilers).toHaveLength(2);
    expect(spoilers[0].querySelector('br')).toBeTruthy();
    expect(spoilers[1].closest('blockquote')).toBeTruthy();
    expect(container.querySelector('p')!.textContent).toBe('前文 行一行二 后文');
  });

  it('single-line inline spoilers and plain multi-line paragraphs are unchanged', () => {
    const { container } = render(<Markdown text={'a <spoiler>x</spoiler> b\nline2'} />);
    const p = container.querySelector('p')!;
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(p.querySelector('.k-spoiler')!.textContent).toBe('x');
    expect(parseBlocks('```\n<spoiler>\n```').map((x) => x.t)).toEqual(['code']);
  });
});

const LESSON_23_SPOILER = [
  '<spoiler>',
  '吉田：日本的生活怎么样？<br>',
  '李：泡了温泉，还看了歌舞伎，（过得）非常愉快。<br>',
  '吉田：你告诉你父母什么时候回去了吗？<br>',
  '李：嗯，昨天用电子邮件告诉我母亲了。',
  '</spoiler>',
].join('\n');

describe('Markdown HTML <br> rendering', () => {
  it('renders the Lesson 23 multi-line Chinese <spoiler> with 3 <br /> elements and no literal <br>', () => {
    const { container } = render(<Markdown text={LESSON_23_SPOILER} />);
    const sp = container.querySelector('.k-spoiler')!;
    expect(sp).toBeTruthy();
    expect(container.textContent).not.toMatch(/<br/i);
    expect(sp.querySelectorAll('br')).toHaveLength(3);
    expect(sp.textContent).toContain('吉田：日本的生活怎么样？');
    expect(sp.textContent).toContain('李：泡了温泉，还看了歌舞伎，（过得）非常愉快。');
    expect(sp.textContent).toContain('吉田：你告诉你父母什么时候回去了吗？');
    expect(sp.textContent).toContain('李：嗯，昨天用电子邮件告诉我母亲了。');
  });

  it('handles <br>, <br/>, <br /> case-insensitively and never interprets attributes or other tags', () => {
    const { container } = render(<Markdown text={'A<br>B<br/>C<br />D<BR>E<BR />F<bravo>G<br class="x">H'} />);
    const p = container.querySelector('p')!;
    expect(p.querySelectorAll('br')).toHaveLength(5);
    expect(p.textContent).toBe('ABCDEF<bravo>G<br class="x">H');
  });

  it('collapses <br>\\n into 1 break while preserving intentional double breaks, space stripping, and indentation', () => {
    const cases: Array<{ md: string; expectedBrs: number; expectedText: string; selector?: string }> = [
      { md: 'Line1<br>\nLine2', expectedBrs: 1, expectedText: 'Line1Line2' },
      { md: 'Line1<br>\r\nLine2', expectedBrs: 1, expectedText: 'Line1Line2' },
      { md: 'A<br>B', expectedBrs: 1, expectedText: 'AB' },
      { md: 'A<br><br>B', expectedBrs: 2, expectedText: 'AB' },
      { md: 'A<br>  <br>B', expectedBrs: 2, expectedText: 'AB' },
      { md: '<spoiler>\nA<br>\n\nB\n</spoiler>', expectedBrs: 2, expectedText: 'AB', selector: '.k-spoiler' },
      { md: 'A\n<br>\nB', expectedBrs: 2, expectedText: 'AB' },
      { md: 'A <br> B', expectedBrs: 1, expectedText: 'AB' },
      { md: 'A<br>\n  B', expectedBrs: 1, expectedText: 'A  B' },
    ];
    for (const c of cases) {
      const { container, unmount } = render(<Markdown text={c.md} />);
      const target = container.querySelector(c.selector ?? 'p')!;
      expect(target.querySelectorAll('br'), c.md).toHaveLength(c.expectedBrs);
      expect(target.textContent, c.md).toBe(c.expectedText);
      unmount();
    }
  });

  it('strips stray leading/trailing <br> inside block and inline spoilers without touching backticked `<br>`', () => {
    const blockTrailing = render(<Markdown text={'<spoiler>\nA<br>\nB<br>\n</spoiler>'} />);
    expect(blockTrailing.container.querySelectorAll('.k-spoiler br')).toHaveLength(1);
    expect(blockTrailing.container.querySelector('.k-spoiler')!.textContent).toBe('AB');
    blockTrailing.unmount();

    const blockBoth = render(<Markdown text={'<spoiler>\n<br>\nA<br>\nB<br>\n<br />\n</spoiler>'} />);
    expect(blockBoth.container.querySelectorAll('.k-spoiler br')).toHaveLength(1);
    expect(blockBoth.container.querySelector('.k-spoiler')!.textContent).toBe('AB');
    blockBoth.unmount();

    const inlineTags = render(<Markdown text={'前 <spoiler><br>A<br>B<br></spoiler> 中 ||<br/>C<br />D<br>|| 后'} />);
    const spoilers = inlineTags.container.querySelectorAll('.k-spoiler');
    expect(spoilers).toHaveLength(2);
    expect(spoilers[0].querySelectorAll('br')).toHaveLength(1);
    expect(spoilers[0].textContent).toBe('AB');
    expect(spoilers[1].querySelectorAll('br')).toHaveLength(1);
    expect(spoilers[1].textContent).toBe('CD');
    inlineTags.unmount();

    const codeInSpoiler = render(<Markdown text={'<spoiler>\n<br>`<br>`<br>\n</spoiler>'} />);
    const sp = codeInSpoiler.container.querySelector('.k-spoiler')!;
    expect(sp.querySelectorAll('br')).toHaveLength(0);
    expect(sp.querySelector('code')?.textContent).toBe('<br>');
    codeInSpoiler.unmount();
  });

  it('preserves literal <br> inside inline code and fenced code blocks', () => {
    const md = [
      '用 `<br>` 和 `<br />` 表示换行。',
      '',
      '```html',
      '<p>Line1<br>',
      'Line2<br /></p>',
      '```',
    ].join('\n');
    const { container } = render(<Markdown text={md} />);
    expect(container.querySelectorAll('br')).toHaveLength(0);
    const codes = Array.from(container.querySelectorAll('p code')).map((c) => c.textContent);
    expect(codes).toEqual(['<br>', '<br />']);
    expect(container.querySelector('pre code')?.textContent).toBe('<p>Line1<br>\nLine2<br /></p>');
  });

  it('renders <br> inside GFM table cells, lists, blockquotes, and headings', () => {
    const md = [
      '## 标题<br>副标题',
      '',
      '| 词汇<br />词性 | 说明 |',
      '|---|---|',
      '| 明日(あした) | 第一行<br>第二行 |',
      '',
      '- 项一<br>续行',
      '',
      '1. 编号一<br />续行',
      '',
      '> 引用一<br>',
      '> 引用二',
    ].join('\n');
    const { container } = render(<Markdown text={md} />);
    expect(container.textContent).not.toMatch(/<br/i);
    expect(container.querySelectorAll('h3 br')).toHaveLength(1);
    expect(container.querySelectorAll('th br')).toHaveLength(1);
    expect(container.querySelectorAll('td br')).toHaveLength(1);
    expect(container.querySelectorAll('ul li br')).toHaveLength(1);
    expect(container.querySelectorAll('ol li br')).toHaveLength(1);
    expect(container.querySelectorAll('blockquote br')).toHaveLength(1);
  });

  it('works cleanly with ruby notation and bold/italic/strikethrough around <br>', () => {
    const { container } = render(
      <Markdown
        text={[
          '知(し)らせました<br>',
          '次(つぎ)',
          '',
          '**吉田**：A<br>',
          '**李**：B',
          '',
          '**加粗1<br>加粗2** *斜体1<br/>斜体2* ~~删除1<br />删除2~~',
        ].join('\n')}
      />,
    );
    expect(container.textContent).not.toMatch(/<br/i);
    const ps = container.querySelectorAll('p');
    expect(ps).toHaveLength(3);

    expect(ps[0].querySelectorAll('br')).toHaveLength(1);
    expect(Array.from(ps[0].querySelectorAll('rt')).map((el) => el.textContent)).toEqual(['し', 'つぎ']);

    expect(ps[1].querySelectorAll('br')).toHaveLength(1);
    expect(Array.from(ps[1].querySelectorAll('strong')).map((el) => el.textContent)).toEqual(['吉田', '李']);

    expect(ps[2].querySelectorAll('strong br')).toHaveLength(1);
    expect(ps[2].querySelectorAll('em br')).toHaveLength(1);
    expect(ps[2].querySelectorAll('s br')).toHaveLength(1);
  });
});

describe('normalizeHtmlBreaks & plain zh renderers', () => {
  it('normalizes <br> variants, CRLF, spaces, indentation, and stray edge breaks', () => {
    expect(normalizeHtmlBreaks('A<br>\nB')).toBe('A\nB');
    expect(normalizeHtmlBreaks('A<br/>\r\nB')).toBe('A\nB');
    expect(normalizeHtmlBreaks('A <br /> B')).toBe('A\nB');
    expect(normalizeHtmlBreaks('A<br>\n  B')).toBe('A\n  B');
    expect(normalizeHtmlBreaks('A<br><br>B')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('A<br>  <br>B')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('A<br>\n\nB')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('A\n<br>\nB')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('<br>\nA<br>\nB<br>\n')).toBe('A\nB');
    expect(normalizeHtmlBreaks('<br><br />')).toBe('');

    const { container } = render(<div>{renderLinesWithBreaks('第一行<br>\n第二行<br>')}</div>);
    expect(container.querySelectorAll('br')).toHaveLength(1);
    expect(container.textContent).toBe('第一行第二行');
  });

  it('renders <br> cleanly in StreamingPreview, GalgameStage, LessonCard, and Grading zh fields', () => {
    const stream = render(
      <StreamingPreview
        preview={{
          turn_id: 't1',
          round_id: 1,
          thought: '',
          startedAt: 0,
          text: '```bilingual\nja: テスト\nzh: "第一行<br>第二行<br>"\n```',
          interrupted: false,
        }}
      />,
    );
    const streamZh = stream.container.querySelector('.k-bi-zh')!;
    expect(streamZh.querySelectorAll('br')).toHaveLength(1);
    expect(streamZh.textContent).toBe('第一行第二行');
    stream.unmount();

    const galSettled = render(
      <GalgameStage
        items={[
          {
            key: 'a1',
            message_id: 'a1',
            kind: 'assistant',
            ts: 1,
            segments: [{ type: 'bilingual', ja_plain: 'テスト', zh: '台词一<br>\n台词二<br>' }],
          },
        ]}
        preview={null}
        stateFiles={{}}
        ctx={makeCtx()}
        policy={{ mode: 'default' } as never}
        onPolicyChange={() => {}}
        onPick={() => {}}
        onExit={() => {}}
      />,
    );
    const galZh = galSettled.container.querySelector('.gg-zh')!;
    expect(galZh.querySelectorAll('br')).toHaveLength(1);
    expect(galZh.textContent).toBe('台词一台词二');
    galSettled.unmount();

    const galStreaming = render(
      <GalgameStage
        items={[]}
        preview={{
          turn_id: 't2',
          round_id: 2,
          thought: '',
          startedAt: 0,
          text: '```bilingual\nja: テスト\nzh: "流式一<br />流式二"\n```',
          interrupted: false,
        }}
        stateFiles={{}}
        ctx={makeCtx()}
        policy={{ mode: 'default' } as never}
        onPolicyChange={() => {}}
        onPick={() => {}}
        onExit={() => {}}
      />,
    );
    const galStreamZh = galStreaming.container.querySelector('.gg-zh.is-static')!;
    expect(galStreamZh.querySelectorAll('br')).toHaveLength(1);
    expect(galStreamZh.textContent).toBe('流式一流式二');
    galStreaming.unmount();

    const lesson = render(
      <LessonCard
        data={{ title: 'L23', examples: [{ ja: '知(し)らせました', zh: '吉田：A<br>\n李：B<br>' }] }}
        ctx={makeCtx()}
      />,
    );
    const lessonZh = lesson.container.querySelector('.kc-line-zh')!;
    expect(lessonZh.querySelectorAll('br')).toHaveLength(1);
    expect(lessonZh.textContent).toBe('吉田：A李：B');
    lesson.unmount();

    const grading = render(
      <Grading
        data={{ pass: true, upgrade: { ja: 'テスト', zh: '行一<br />行二' } }}
        ctx={makeCtx()}
      />,
    );
    const gradeZh = grading.container.querySelector('.kc-line-zh')!;
    expect(gradeZh.querySelectorAll('br')).toHaveLength(1);
    expect(gradeZh.textContent).toBe('行一行二');
    grading.unmount();

    const emptyZh = render(
      <LessonCard
        data={{ title: 'L23', examples: [{ ja: 'テスト', zh: ' <br> ' }] }}
        ctx={makeCtx()}
      />,
    );
    expect(emptyZh.container.querySelector('.kc-line-zh')).toBeNull();
    emptyZh.unmount();
  });
});
