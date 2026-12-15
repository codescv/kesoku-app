import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Markdown, parseBlocks, renderInline, scanInlineMathSpans } from '../src/features/segments/Markdown';
import { StreamingPreview } from '../src/features/stream/StreamingPreview';
import { extractRangeText } from '../src/features/session/SelectionQuote';
import { splitNarrationMarkdown } from '../src/features/modes/galgame/paginate';

afterEach(() => cleanup());

function md(text: string) {
  return render(<Markdown text={text} />).container;
}

describe('Markdown LaTeX math rendering', () => {
  it('renders inline $...$ and \\(...\\) formulas including CJK-adjacent text, subscripts, stars, and norms', () => {
    const c = md('设$x=1$，最优解为$x^* = \\arg\\min_x f(x)$，向量范数$\\|v\\|_2$，以及\\(E = mc^2\\)与$a_1 + a_2$。');
    const maths = c.querySelectorAll('.k-math-inline');
    expect(maths).toHaveLength(5);
    expect(c.querySelectorAll('.katex')).toHaveLength(5);
    expect(Array.from(maths).map((el) => el.getAttribute('data-math-src'))).toEqual([
      '$x=1$',
      '$x^* = \\arg\\min_x f(x)$',
      '$\\|v\\|_2$',
      '\\(E = mc^2\\)',
      '$a_1 + a_2$',
    ]);
    // Subscripts, stars, and double-pipes inside math must never trigger italic/bold/spoiler.
    expect(c.querySelector('em')).toBeNull();
    expect(c.querySelector('strong')).toBeNull();
    expect(c.querySelector('.k-spoiler')).toBeNull();
  });

  it('renders block $$...$$, \\[...\\], and fenced ```math blocks including aligned environments and no blank line before block', () => {
    const src = [
      '根据勾股定理：',
      '$$',
      'a^2 + b^2 = c^2',
      '$$',
      '矩阵分解：',
      '\\[',
      '\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}',
      '\\]',
      '单行公式：',
      '$$E = mc^2$$',
      '\\[\\int_0^1 x\\,dx = \\frac{1}{2}\\]',
      '```math',
      '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
      '```',
      '多行环境：',
      '$$\\begin{aligned}',
      'a &= b + c \\\\',
      'd &= e + f',
      '\\end{aligned}$$',
    ].join('\n');

    const blocks = parseBlocks(src);
    expect(blocks.filter((b) => b.t === 'math')).toHaveLength(6);

    const c = md(src);
    const blockMaths = c.querySelectorAll('div.k-math-block');
    expect(blockMaths).toHaveLength(6);
    expect(c.querySelectorAll('.katex-display')).toHaveLength(6);
  });

  it('handles embedded $$...$$ and \\[...\\] inside paragraphs, blockquotes, and spoilers with valid HTML nesting', () => {
    const src = [
      '结果 $$x^2 + y^2 = r^2$$ 成立，且 \\[y = kx + b\\] 也成立。',
      '',
      '> $$',
      '> \\lim_{n \\to \\infty} \\left(1 + \\frac{1}{n}\\right)^n = e',
      '> $$',
      '',
      '<spoiler>答案是 $x = 42$</spoiler> 和 ||$\\|u\\|$||',
    ].join('\n');
    const c = md(src);
    // Display math inside <p> / <blockquote> uses <span> (never <div> inside <p>).
    expect(c.querySelector('p div')).toBeNull();
    expect(c.querySelectorAll('p span.k-math-block')).toHaveLength(2);
    expect(c.querySelectorAll('blockquote span.k-math-block')).toHaveLength(1);
    expect(c.querySelectorAll('.k-spoiler .k-math-inline')).toHaveLength(2);
    expect(c.querySelectorAll('.katex')).toHaveLength(5);
  });

  it('works cleanly with bold, italic, ruby, and links without corrupting URLs containing $', () => {
    const src = '**最优解 $x^*$**、*$f(x)$*、漢字(かな)与$y^2$、[公式 $E=mc^2$](https://example.com/$1/$2)';
    const c = md(src);
    expect(c.querySelector('strong .k-math-inline')?.getAttribute('data-math-src')).toBe('$x^*$');
    expect(c.querySelector('em .k-math-inline')?.getAttribute('data-math-src')).toBe('$f(x)$');
    expect(c.querySelector('rt')?.textContent).toBe('かな');
    const link = c.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://example.com/$1/$2');
    expect(link.querySelector('.k-math-inline')?.getAttribute('data-math-src')).toBe('$E=mc^2$');
    expect(c.querySelectorAll('.katex')).toHaveLength(4);
  });

  it('keeps pipe symbols inside math intact in GFM table cells while splitting currency cells properly', () => {
    const src = [
      '| 表达式 | 含义 |',
      '|---|---|',
      '| $|x|$ | 绝对值 |',
      '| $\\|v\\|_2$ | L2 范数 |',
      '| $5 | $10 |',
    ].join('\n');
    const blocks = parseBlocks(src);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      t: 'table',
      rows: [
        ['$|x|$', '绝对值'],
        ['$\\|v\\|_2$', 'L2 范数'],
        ['$5', '$10'],
      ],
    });
    const c = md(src);
    expect(c.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(c.querySelectorAll('td .k-math-inline')).toHaveLength(2);
    expect(c.querySelectorAll('tbody tr')[2]!.textContent).toBe('$5$10');
  });

  it('protects currency amounts, escaped dollars, inline code, fenced code, and empty delimiters', () => {
    const currencyCases = [
      '单价 $5',
      '价格 $5 和 $10',
      '从$5到$10',
      '区间 $5-$10',
      '空格 $ x + y $ 不算',
      '5$ and 10$',
      '空的 $$$$ 和 $$   $$ 与 \\(\\) 与 \\[\\]',
    ];
    for (const s of currencyCases) {
      const c = md(s);
      expect(c.querySelector('.k-math'), s).toBeNull();
      expect(c.querySelector('.katex'), s).toBeNull();
      cleanup();
    }

    // Escaped dollar unescapes cleanly in prose, and works alongside real math and `\$` inside math.
    const c1 = md('售价 \\$50 到 \\$100，公式 $x = 50$，符号 $\\$$');
    expect(c1.querySelectorAll('.k-math-inline')).toHaveLength(2);
    expect(c1.textContent).toContain('售价 $50 到 $100');
    const c1Range = document.createRange();
    c1Range.selectNodeContents(c1);
    expect(extractRangeText(c1Range)).toBe('售价 $50 到 $100，公式 $x = 50$，符号 $\\$$');
    expect(c1.querySelectorAll('.k-math-inline .katex-html')[1]?.textContent).toBe('$');
    cleanup();

    // `$5` before real math or inline code must not swallow them.
    const c2 = md('price is $5 and $x^2$ and `$y^2$`');
    expect(c2.querySelectorAll('.k-math-inline')).toHaveLength(1);
    expect(c2.querySelector('.k-math-inline')?.getAttribute('data-math-src')).toBe('$x^2$');
    expect(c2.querySelector('code')?.textContent).toBe('$y^2$');
    cleanup();

    // Inline code and fenced code (including ```latex) stay literal code.
    const c3 = md('用 `$x^2$` 和 ``$y^2$``\n\n```latex\n$$E = mc^2$$\n```');
    expect(c3.querySelector('.k-math')).toBeNull();
    expect(c3.querySelector('pre code')?.textContent).toBe('$$E = mc^2$$');
  });

  it('handles streaming unclosed math safely and renders closed ```math in StreamingPreview', () => {
    const unclosed = render(
      <StreamingPreview
        preview={{
          turn_id: 't1',
          round_id: 1,
          thought: '',
          startedAt: 0,
          text: '推导中：\n$$\n\\int_0^1 x',
          interrupted: false,
        }}
      />,
    );
    expect(unclosed.container.querySelector('.k-math')).toBeNull();
    expect(unclosed.container.textContent).toContain('\\int_0^1 x');
    unclosed.unmount();

    const closed = render(
      <StreamingPreview
        preview={{
          turn_id: 't2',
          round_id: 1,
          thought: '',
          startedAt: 0,
          text: '完成：\n```math\nE = mc^2\n```',
          interrupted: false,
        }}
      />,
    );
    expect(closed.container.querySelectorAll('div.k-math-block .katex-display')).toHaveLength(1);
    closed.unmount();
  });

  it('blocks XSS payloads, bounds macro bombs, handles invalid LaTeX gracefully, and avoids sentinel collisions', () => {
    const xss = [
      '$<img src=x onerror=alert(1)>$',
      '$\\href{javascript:alert(1)}{click}$',
      '$\\url{javascript:alert(1)}$',
      '$\\htmlClass{evil}{x}$',
      '$\\htmlId{evil}{x}$',
      '$\\htmlStyle{color:red}{x}$',
      '$\\includegraphics{https://evil.test/x.png}$',
    ].join(' ');
    const c = md(xss);
    expect(c.querySelector('script')).toBeNull();
    expect(c.querySelector('img')).toBeNull();
    expect(c.querySelector('a')).toBeNull();
    expect(c.querySelector('[onerror]')).toBeNull();
    expect(c.querySelector('.evil')).toBeNull();
    expect(c.querySelector('#evil')).toBeNull();
    expect(c.querySelectorAll('[href], [src], [onclick], [onerror]')).toHaveLength(0);
    cleanup();

    // Invalid LaTeX and recursive macro bomb must never throw or freeze.
    const bad = md('语法错 $\\frac{1}$ 与宏炸弹 $\\def\\x{\\x\\x}\\x$');
    expect(bad.querySelectorAll('.k-math, .k-math-fallback').length).toBeGreaterThanOrEqual(2);
    cleanup();

    // User text containing internal sentinel bytes must not collide with math placeholders.
    const sentinel = md('\uE000m0:0\uE001 和 $x^2$');
    expect(sentinel.textContent).toContain('\uE000m0:0\uE001');
    expect(sentinel.querySelectorAll('.katex')).toHaveLength(1);
  });

  it('SelectionQuote extracts clean LaTeX source without MathML/annotation duplication', () => {
    const c = md('能量公式 $E = mc^2$ 如下：\n\n$$\na^2 + b^2 = c^2\n$$\n\n完毕。');
    const range = document.createRange();
    range.selectNodeContents(c);
    const extracted = extractRangeText(range);
    expect(extracted).toBe('能量公式 $E = mc^2$ 如下：\n$$\na^2 + b^2 = c^2\n$$\n完毕。');
  });

  it('Galgame pagination keeps display math atomic and never splits inside inline formulas', () => {
    const multiLineMath = '前文。\n\n$$\nf(x) = 1\n\ng(x) = 2\n$$\n\n后文。';
    const pages1 = splitNarrationMarkdown(multiLineMath, 30);
    expect(pages1).toContain('$$\nf(x) = 1\n\ng(x) = 2\n$$');

    const inlineComma = '考虑一个非常长的公式 $f(x_1, x_2, x_3) = a_1 + a_2 + a_3 + 0.5$，然后继续说明。';
    const pages2 = splitNarrationMarkdown(inlineComma, 24);
    expect(pages2.some((p) => p.includes('$f(x_1, x_2, x_3) = a_1 + a_2 + a_3 + 0.5$'))).toBe(true);
  });

  it('stays linear O(n) on adversarial unclosed delimiter inputs', () => {
    const n = 20000;
    const cases: Array<[string, () => unknown]> = [
      ['unclosed $a runs', () => renderInline('$a '.repeat(n / 2))],
      ['currency $a$1 runs', () => renderInline('$a' + '$1'.repeat(n / 2))],
      ['unclosed $$ long tail', () => renderInline('$$' + 'a '.repeat(n / 2))],
      ['unclosed \\( runs', () => renderInline('\\(a '.repeat(n / 4))],
      ['unclosed \\[ runs', () => renderInline('\\[a '.repeat(n / 4))],
      ['scanInlineMathSpans unclosed \\[ runs', () => scanInlineMathSpans('\\[a '.repeat(n / 4))],
      ['scanInlineMathSpans unclosed \\( runs', () => scanInlineMathSpans('\\(x '.repeat(n / 4))],
      ['parseBlocks unclosed \\[ lines', () => parseBlocks('\\[ x\n'.repeat(n / 4))],
      ['parseBlocks unclosed $$ tail', () => parseBlocks('$$\n' + 'x\n'.repeat(n / 4))],
    ];
    for (const [name, fn] of cases) {
      const t0 = performance.now();
      fn();
      expect(performance.now() - t0, name).toBeLessThan(250);
    }
  });
});
