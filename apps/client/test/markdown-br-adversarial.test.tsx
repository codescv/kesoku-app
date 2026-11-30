import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Markdown, normalizeHtmlBreaks, parseBlocks, renderInline, renderLinesWithBreaks } from '../src/features/segments/Markdown';

afterEach(() => cleanup());

function md(text: string) {
  return render(<Markdown text={text} />).container;
}

describe('HTML <br> adversarial: injection safety', () => {
  it('never turns attribute-bearing / malformed tags into elements', () => {
    const c = md('A<br onerror="alert(1)">B<br/ >C<br><script>alert(1)</script>D<img src=x onerror=alert(1)><br\t/>E');
    expect(c.querySelector('script')).toBeNull();
    expect(c.querySelector('img')).toBeNull();
    expect(c.querySelectorAll('[onerror]')).toHaveLength(0);
    const p = c.querySelector('p')!;
    // only the bare `<br>` and `<br\t/>` become elements
    expect(p.querySelectorAll('br')).toHaveLength(2);
    expect(p.textContent).toBe('A<br onerror="alert(1)">B<br/ >C<script>alert(1)</script>D<img src=x onerror=alert(1)>E');
  });

  it('plain zh helper also leaves non-bare tags as literal text', () => {
    expect(normalizeHtmlBreaks('A<br onerror=x>B<bravo>C<br/ >D')).toBe('A<br onerror=x>B<bravo>C<br/ >D');
    const { container } = render(<div>{renderLinesWithBreaks('A<br><script>x</script>')}</div>);
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toBe('A<script>x</script>');
  });
});

describe('HTML <br> adversarial: spoiler boundaries', () => {
  it('empty / whitespace-only spoilers with <br> render no break and no literal tag', () => {
    for (const src of ['<spoiler><br></spoiler>', '<spoiler>   <br>   </spoiler>', '<spoiler>\n<br>\n</spoiler>', '||<br>||']) {
      const c = md(src);
      expect(c.textContent, src).not.toMatch(/<br/i);
      expect(c.querySelectorAll('br'), src).toHaveLength(0);
    }
  });

  it('keeps backticked `<br>` at the start/end of a block spoiler and adjacent bold intact', () => {
    const c = md('<spoiler>\n`<br>` 开头<br>\n**结尾**<br>\n中间 `<br/>`\n</spoiler>');
    const sp = c.querySelector('.k-spoiler')!;
    expect(Array.from(sp.querySelectorAll('code')).map((x) => x.textContent)).toEqual(['<br>', '<br/>']);
    expect(sp.querySelector('strong')?.textContent).toBe('结尾');
    expect(sp.querySelectorAll('br')).toHaveLength(2);
    expect(sp.textContent).toBe('<br> 开头结尾中间 <br/>');
  });

  it('strips a trailing <br> followed by whitespace-only lines inside a spoiler', () => {
    const c = md('<spoiler>\nA<br>\nB<br>\n   \n</spoiler>');
    const sp = c.querySelector('.k-spoiler')!;
    expect(sp.querySelectorAll('br')).toHaveLength(1);
    expect(sp.textContent).toBe('AB');
  });

  it('multi-line inline spoiler inside a paragraph keeps outer text and only 1 break', () => {
    const c = md('前文 <spoiler>行1<br>\n行2</spoiler> 后文');
    const p = c.querySelector('p')!;
    const sp = p.querySelector('.k-spoiler')!;
    expect(sp.querySelectorAll('br')).toHaveLength(1);
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(p.textContent).toBe('前文 行1行2 后文');
  });

  it('spoilers with <br> inside list items, table cells and blockquotes', () => {
    const c = md(
      ['- <spoiler>行1<br>行2</spoiler>', '', '| 列 |', '|---|', '| <spoiler>行1<br>行2</spoiler> |', '', '> ||行1<br>', '> 行2||'].join('\n'),
    );
    expect(c.textContent).not.toMatch(/<br|spoiler|\|\|/i);
    expect(c.querySelectorAll('li .k-spoiler br')).toHaveLength(1);
    expect(c.querySelectorAll('td .k-spoiler br')).toHaveLength(1);
    expect(c.querySelectorAll('blockquote .k-spoiler br')).toHaveLength(1);
    expect(c.querySelectorAll('blockquote br')).toHaveLength(1);
  });
});

describe('HTML <br> adversarial: inline formatting & blocks', () => {
  it('works next to links and ruby', () => {
    const c = md('[链接](https://example.com)<br>漢字(かんじ)<br/>仮名(かな)');
    const p = c.querySelector('p')!;
    expect(p.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(p.querySelectorAll('br')).toHaveLength(2);
    expect(Array.from(p.querySelectorAll('rt')).map((x) => x.textContent)).toEqual(['かんじ', 'かな']);
  });

  it('A<br>\\n\\nB yields two paragraphs and no literal tag', () => {
    expect(parseBlocks('A<br>\n\nB').map((b) => b.t)).toEqual(['p', 'p']);
    const c = md('A<br>\n\nB');
    expect(c.textContent).toBe('AB');
  });

  it('table cell with bold + <br> keeps columns aligned', () => {
    const blocks = parseBlocks('| a | b |\n|---|---|\n| **粗**<br>细 | x<br />y |');
    expect(blocks[0]).toMatchObject({ t: 'table', rows: [['**粗**<br>细', 'x<br />y']] });
    const c = md('| a | b |\n|---|---|\n| **粗**<br>细 | x<br />y |');
    expect(c.querySelectorAll('td')).toHaveLength(2);
    expect(c.querySelectorAll('td br')).toHaveLength(2);
    expect(c.querySelector('td strong')?.textContent).toBe('粗');
  });

  it('double-backtick-ish input never produces a <br> element from the code body', () => {
    const c = md('``<br>``');
    expect(c.querySelectorAll('br')).toHaveLength(0);
    expect(c.textContent).toContain('<br>');
  });

  it('renderInline handles CRLF after <br> (direct callers like GalgameStage skip parseBlocks)', () => {
    const { container } = render(<p>{renderInline('A<br>\r\nB')}</p>);
    expect(container.querySelectorAll('br')).toHaveLength(1);
    expect(container.textContent).toBe('AB');
  });
});

describe('HTML <br> adversarial: plain zh helper edge cases', () => {
  it('handles empty, whitespace, CRLF and repeated breaks', () => {
    expect(normalizeHtmlBreaks('')).toBe('');
    expect(normalizeHtmlBreaks('  <br>  ')).toBe('');
    expect(normalizeHtmlBreaks('单行<br>')).toBe('单行');
    expect(normalizeHtmlBreaks('A\r\n<br>\r\nB')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('A<BR><Br/>B')).toBe('A\n\nB');
    expect(normalizeHtmlBreaks('漢字(かんじ)<br>中文')).toBe('漢字(かんじ)\n中文');
  });
});

describe('HTML <br> adversarial: performance', () => {
  // Each case is ~0.5-4s at n=20k with unanchored `[ \t]*<br…` / `(?:\n[ \t]*)+$` patterns (O(n²));
  // linear patterns finish in a few ms.
  const n = 20000;
  const spaces = ' '.repeat(n);
  const cases: Array<[string, () => unknown]> = [
    ['normalizeHtmlBreaks: space run', () => normalizeHtmlBreaks(`a${spaces}x<br>`)],
    ['normalizeHtmlBreaks: blank-line run', () => normalizeHtmlBreaks(`a${'\n '.repeat(n)}x`)],
    ['renderInline: space run', () => renderInline(`a${spaces}x`)],
    ['spoiler trailing strip: space run', () => renderInline(`<spoiler>${spaces}x<br></spoiler>`)],
    ['spoiler trailing strip: newline run', () => renderInline(`<spoiler>${'\n'.repeat(n)}x<br></spoiler>`)],
  ];
  for (const [name, fn] of cases) {
    it(`${name} stays linear`, () => {
      const t0 = performance.now();
      fn();
      expect(performance.now() - t0).toBeLessThan(250);
    });
  }
});
